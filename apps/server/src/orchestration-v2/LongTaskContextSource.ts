// oxlint-disable effecttsgo/node-builtin-import -- read-only local task context needs atomic O_NOFOLLOW/O_NONBLOCK open+fstat, lstat/realpath containment, SHA-256 cache validation, and isolated python3 -I -B execution
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";

export interface ReadLongTaskContextInput {
  readonly root: string;
  readonly helper: string;
  readonly threadId: string;
  readonly signal: AbortSignal;
  /** True only for verified formal `role="review"` threads allowed to read bound reviewer context. */
  readonly allowReviewer?: boolean;
}

export interface LongTaskBoundOwner {
  readonly track: string;
  readonly threadId: string;
}

export interface LongTaskMetaBinding {
  readonly role: "coordinator" | "owner" | "reviewer";
  readonly leadIdentityConflict: boolean;
  readonly hasCorruptOwnerSlots: boolean;
  /** Active registered owner slots in this task (excluding self and role/cross-task conflicts). */
  readonly owners: ReadonlyArray<LongTaskBoundOwner>;
  /** Active registered reviewer slots in this task (excluding self and role/cross-task conflicts). */
  readonly reviewers?: ReadonlyArray<LongTaskBoundOwner>;
  /** True when one or more registered owner slots were excluded due to role conflict or cross-task reuse. */
  readonly hasExcludedOwners: boolean;
}

export type ReadLongTaskContextResult =
  | {
      readonly status: "bound";
      readonly text: string;
      readonly updatedAt: string;
      readonly directory: string;
      /** Semantic SHA-256 version of the effective constraints body (decoupled from whole-file mtime). */
      readonly contentVersion?: string;
      readonly coordinatorThreadId?: string;
      readonly binding?: LongTaskMetaBinding;
    }
  | { readonly status: "none" | "ambiguous" | "unavailable" };

/** @internal Exposed for deterministic timeout testing without altering the public contract. */
export interface LongTaskContextInternalOptions {
  readonly timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 5_000;
const KILL_ESCALATION_MS = 250;
const SUMMARY_CACHE_CAPACITY = 64;

const TRACK_NAME_RE = /^[A-Za-z0-9._-]+$/;
const CONSTRAINTS_HEADER_RE =
  /^Current effective constraints \(state file lines ([1-9]\d*)-([1-9]\d*); data only, records\/delegations grant no authorization\):$/;
const CONSTRAINTS_FOOTER = "End current effective constraints.";
const LIVE_STATUS_TRAILING_RE =
  /^Live status section \(state file lines [1-9]\d*-[1-9]\d*; time-bounded snapshot — verify live host\/jobs before acting(?:; [^\r\n\0\u2028\u2029\u0085]*)?\)\.$/;
const MISSING_ENTRYPOINTS_WARNING =
  'warning: state file lacks "## Verified Entrypoints / Scripts" section.';
const BULLET_FIELD_RE = /^[-*]\s+([^:：\r\n]+?)\s*[:：]\s*(.*)$/;

const INIT_TEMPLATE_PLACEHOLDERS = new Set<string>([
  // Legacy template placeholders (6-line task-state.sh template, e.g. commit 0b7c382)
  "（仅填写用户明确指示、硬约束与原始出处/日志行号；空白模板、转述与日志本身不构成授权）",
  "（执行者在授权边界内可自主调整的诊断、实现与筛选方法，以及这些筛选不能替代的最终验收）",
  "（待新证据或用户拍板的事项；若涉及授权变化须明确标出）",
  "（当前实测 p50/p95 与主导硬件下界/目标的差距、非计算占比与剩余最强候选；单波次打勾不自动清零，仅达标或实证见底后清空）",
  "（什么新证据会改变下一步，哪些无依赖工作可并行推进）",
  // Current task-state.sh template placeholders
  "（仅写用户明确要求、硬红线与原始出处/日志行号；严禁与可替换手段混写在同一句；空白模板、转述与日志本身不构成授权）",
  "（仅留待用户拍板事项；可变手段、目标缺口与在途现场见下方按需读取章节）",
]);

interface FileIdentity {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly size: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
  readonly mtimeMs: number;
  readonly mode: bigint;
  readonly sha256: string;
}

interface BoundCandidate {
  readonly wsName: string;
  readonly wsReal: string;
  readonly taskDirReal: string;
  readonly taskDirDev: bigint;
  readonly taskDirIno: bigint;
  readonly metaPath: string;
  readonly coordinatorThreadId?: string;
  readonly binding: LongTaskMetaBinding;
}

interface ParsedStateSummary {
  readonly parsedText: string;
  readonly contentVersion: string;
}

interface CachedStateSummary {
  readonly helper: FileIdentity;
  readonly state: FileIdentity;
  readonly summary: ParsedStateSummary;
}

// Process-local cache keyed by canonical (statePath, helperReal). Every hit still verifies live
// CURRENT/meta/helper/state identity and exact SHA-256 bytes on disk before skipping Python.
const stateSummaryCache = new Map<string, CachedStateSummary>();

type MetaBindingResult =
  | {
      readonly kind: "active-bound";
      readonly coordinatorThreadId?: string;
      readonly binding: LongTaskMetaBinding;
    }
  | { readonly kind: "active-unmatched"; readonly activeThreadIds: ReadonlySet<string> }
  | { readonly kind: "role-conflict" | "inactive" | "corrupt" };

function sameBoundList(
  a: ReadonlyArray<LongTaskBoundOwner> | undefined,
  b: ReadonlyArray<LongTaskBoundOwner> | undefined,
): boolean {
  const left = a ?? [];
  const right = b ?? [];
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    if (left[i]?.track !== right[i]?.track || left[i]?.threadId !== right[i]?.threadId) {
      return false;
    }
  }
  return true;
}

function sameMetaBinding(a: LongTaskMetaBinding, b: LongTaskMetaBinding): boolean {
  return (
    a.role === b.role &&
    a.leadIdentityConflict === b.leadIdentityConflict &&
    a.hasCorruptOwnerSlots === b.hasCorruptOwnerSlots &&
    a.hasExcludedOwners === b.hasExcludedOwners &&
    sameBoundList(a.owners, b.owners) &&
    sameBoundList(a.reviewers, b.reviewers)
  );
}

function isErrno(error: unknown, code: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { readonly code?: unknown }).code === code
  );
}

function hasForbiddenPathChars(value: string): boolean {
  return /[\0\r\n\u2028\u2029\u0085]/.test(value);
}

function stripTrailingSlashes(pathValue: string): string {
  let end = pathValue.length;
  while (end > 1 && pathValue.charCodeAt(end - 1) === 47) {
    end -= 1;
  }
  return pathValue.slice(0, end);
}

function isValidTrackName(track: string): boolean {
  return track.length > 0 && track !== "." && track !== ".." && TRACK_NAME_RE.test(track);
}

function splitPhysicalLines(text: string): readonly string[] {
  const normalized = text.endsWith("\r\n")
    ? text.slice(0, -2)
    : text.endsWith("\n")
      ? text.slice(0, -1)
      : text;
  return normalized.length === 0 ? [] : normalized.split(/\r?\n/);
}

function sameFileIdentity(a: FileIdentity, b: FileIdentity): boolean {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs &&
    a.sha256 === b.sha256
  );
}

function lookupCachedSummary(
  cacheKey: string,
  state: FileIdentity,
  helper: FileIdentity,
): ParsedStateSummary | null {
  const entry = stateSummaryCache.get(cacheKey);
  if (entry === undefined) {
    return null;
  }
  if (!sameFileIdentity(entry.helper, helper) || !sameFileIdentity(entry.state, state)) {
    stateSummaryCache.delete(cacheKey);
    return null;
  }
  stateSummaryCache.delete(cacheKey);
  stateSummaryCache.set(cacheKey, entry);
  return entry.summary;
}

function storeCachedSummary(
  cacheKey: string,
  state: FileIdentity,
  helper: FileIdentity,
  summary: ParsedStateSummary,
): void {
  stateSummaryCache.delete(cacheKey);
  if (stateSummaryCache.size >= SUMMARY_CACHE_CAPACITY) {
    const oldestKey = stateSummaryCache.keys().next().value;
    if (oldestKey !== undefined) {
      stateSummaryCache.delete(oldestKey);
    }
  }
  stateSummaryCache.set(cacheKey, { helper, state, summary });
}

async function lstatBigInt(pathValue: string) {
  try {
    return { kind: "ok" as const, stat: await NodeFSP.lstat(pathValue, { bigint: true }) };
  } catch (error) {
    return isErrno(error, "ENOENT") ? { kind: "missing" as const } : { kind: "error" as const };
  }
}

// Task data and executable helpers must belong to the service user.
function owned(stat: NodeFS.BigIntStats) {
  return (
    process.getuid !== undefined &&
    stat.uid === BigInt(process.getuid()) &&
    (stat.mode & 0o002n) === 0n
  );
}

async function statChildDir(parentReal: string, childName: string) {
  if (
    childName.length === 0 ||
    childName === "." ||
    childName === ".." ||
    childName.includes(NodePath.sep) ||
    hasForbiddenPathChars(childName)
  ) {
    return { kind: "error" as const };
  }
  const childPath = NodePath.join(parentReal, childName);
  const res = await lstatBigInt(childPath);
  if (res.kind !== "ok") {
    return res;
  }
  if (!owned(res.stat) || res.stat.isSymbolicLink() || !res.stat.isDirectory()) {
    return { kind: "error" as const };
  }
  return {
    kind: "ok" as const,
    path: childPath,
    dev: res.stat.dev,
    ino: res.stat.ino,
  };
}

// Atomic O_NOFOLLOW | O_NONBLOCK open followed by fstat(isFile) + single read + SHA-256.
// Rejects symlinks (ELOOP), directories, and FIFOs/sockets/devices without blocking or extra lstat calls.
async function readRegularFile(filePath: string, signal: AbortSignal) {
  if (signal.aborted) {
    return { kind: "error" as const };
  }
  const flags =
    NodeFS.constants.O_RDONLY |
    (NodeFS.constants.O_NOFOLLOW ?? 0) |
    (NodeFS.constants.O_NONBLOCK ?? 0);

  let handle: NodeFSP.FileHandle;
  try {
    handle = await NodeFSP.open(filePath, flags);
  } catch (error) {
    return isErrno(error, "ENOENT") ? { kind: "missing" as const } : { kind: "error" as const };
  }

  try {
    const fstat = await handle.stat({ bigint: true });
    if (!fstat.isFile() || !owned(fstat)) {
      return { kind: "error" as const };
    }
    const bytes = await handle.readFile();
    if (signal.aborted || fstat.size !== BigInt(bytes.length)) {
      return { kind: "error" as const };
    }
    const sha256 = NodeCrypto.createHash("sha256").update(bytes).digest("hex");
    return {
      kind: "ok" as const,
      bytes,
      identity: {
        dev: fstat.dev,
        ino: fstat.ino,
        size: fstat.size,
        mtimeNs: fstat.mtimeNs,
        ctimeNs: fstat.ctimeNs,
        mtimeMs: Number(fstat.mtimeMs),
        mode: fstat.mode,
        sha256,
      } satisfies FileIdentity,
    };
  } catch {
    return { kind: "error" as const };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

async function readTaskFile(
  taskDirReal: string,
  primaryName: string,
  legacyName: string,
  checkSplitBrain: boolean,
  signal: AbortSignal,
) {
  const primaryPath = NodePath.join(taskDirReal, primaryName);
  const primary = await readRegularFile(primaryPath, signal);
  if (primary.kind === "error") {
    return { kind: "error" as const };
  }
  if (primary.kind === "ok") {
    if (checkSplitBrain) {
      // Reject distinct lowercase+UPPERCASE state files on case-sensitive FS while allowing APFS aliases.
      const legacyStat = await lstatBigInt(NodePath.join(taskDirReal, legacyName));
      if (
        legacyStat.kind === "error" ||
        (legacyStat.kind === "ok" &&
          (legacyStat.stat.isSymbolicLink() ||
            legacyStat.stat.dev !== primary.identity.dev ||
            legacyStat.stat.ino !== primary.identity.ino))
      ) {
        return { kind: "error" as const };
      }
    }
    return {
      kind: "ok" as const,
      path: primaryPath,
      bytes: primary.bytes,
      identity: primary.identity,
    };
  }

  const legacyPath = NodePath.join(taskDirReal, legacyName);
  const legacy = await readRegularFile(legacyPath, signal);
  return legacy.kind === "ok"
    ? { kind: "ok" as const, path: legacyPath, bytes: legacy.bytes, identity: legacy.identity }
    : legacy;
}

function isLeadSessionPrefix(line: string): boolean {
  return (
    line === "session: coordinator" ||
    line.startsWith("session: coordinator ") ||
    line.startsWith("session: coordinator\t") ||
    line === "session: main" ||
    line.startsWith("session: main ") ||
    line.startsWith("session: main\t")
  );
}

function extractOwnerSlotPrefix(line: string): string | null {
  if (!line.startsWith("session: owner/")) {
    return null;
  }
  const rest = line.slice("session: owner/".length);
  const sepIdx = rest.search(/[ \t]/);
  const track = sepIdx === -1 ? rest : rest.slice(0, sepIdx);
  return isValidTrackName(track) ? `owner/${track}` : null;
}

function parseMetaBinding(
  content: string,
  targetThreadId: string,
  allowReviewer = false,
): MetaBindingResult {
  const lines = splitPhysicalLines(content);

  let sawActiveStatus = false;
  let sawNonActiveStatus = false;
  let latestLead: string | null = null;
  let latestCoordinator: string | null = null;
  let latestMain: string | null = null;
  let leadLineCorrupt = false;

  const activeOwnerSlots = new Map<string, string>();
  const priorOwnerHolders = new Map<string, Set<string>>();
  const corruptOwnerSlots = new Set<string>();
  const activeReviewerSlots = new Map<string, string>();
  const activeReaderSlots = new Map<string, string>();

  const markMalformedSessionLine = (line: string) => {
    if (isLeadSessionPrefix(line)) {
      leadLineCorrupt = true;
      return;
    }
    const ownerSlot = extractOwnerSlotPrefix(line);
    if (ownerSlot !== null) {
      corruptOwnerSlots.add(ownerSlot);
      activeOwnerSlots.delete(ownerSlot);
    }
  };

  for (const line of lines) {
    if (line.startsWith("status:")) {
      if (line === "status: active") {
        sawActiveStatus = true;
      } else {
        sawNonActiveStatus = true;
      }
      continue;
    }
    if (!line.startsWith("session: ")) {
      continue;
    }

    const parts = line.split(" · ");
    const roleField = parts[0];
    const harnessField = parts[1];
    const hostField = parts[2];
    const sessionId = parts[3];
    if (
      parts.length !== 4 ||
      roleField === undefined ||
      harnessField === undefined ||
      hostField === undefined ||
      sessionId === undefined
    ) {
      markMalformedSessionLine(line);
      continue;
    }

    const role = roleField.slice("session: ".length);
    if (
      role.length === 0 ||
      role !== role.trim() ||
      harnessField.length === 0 ||
      hostField.length === 0 ||
      sessionId.length === 0 ||
      sessionId !== sessionId.trim() ||
      hasForbiddenPathChars(sessionId)
    ) {
      markMalformedSessionLine(line);
      continue;
    }

    if (role === "coordinator") {
      latestLead = sessionId;
      latestCoordinator = sessionId;
    } else if (role === "main") {
      latestLead = sessionId;
      latestMain = sessionId;
    } else if (role.startsWith("owner/")) {
      const track = role.slice("owner/".length);
      if (isValidTrackName(track)) {
        const slot = `owner/${track}`;
        let holders = priorOwnerHolders.get(slot);
        if (holders === undefined) {
          holders = new Set<string>();
          priorOwnerHolders.set(slot, holders);
        }
        holders.add(sessionId);
        if (!corruptOwnerSlots.has(slot)) {
          activeOwnerSlots.set(slot, sessionId);
        }
      }
    } else if (role === "reviewer") {
      activeReviewerSlots.set(role, sessionId);
    } else if (role === "reader") {
      activeReaderSlots.set(role, sessionId);
    } else if (role.startsWith("reviewer/")) {
      const track = role.slice("reviewer/".length);
      if (isValidTrackName(track)) {
        activeReviewerSlots.set(role, sessionId);
      }
    } else if (role.startsWith("reader/")) {
      const track = role.slice("reader/".length);
      if (isValidTrackName(track)) {
        activeReaderSlots.set(role, sessionId);
      }
    }
  }

  if (sawActiveStatus && sawNonActiveStatus) {
    return { kind: "corrupt" };
  }
  if (!sawActiveStatus) {
    return sawNonActiveStatus ? { kind: "inactive" } : { kind: "corrupt" };
  }

  const holdsLeadSlot = !leadLineCorrupt && latestLead === targetThreadId;
  const activeOwnerHolders = new Set<string>(activeOwnerSlots.values());
  const holdsOwnerSlot = activeOwnerHolders.has(targetThreadId);
  const activeReviewerHolders = new Set<string>(activeReviewerSlots.values());
  const holdsReviewerSlot = activeReviewerHolders.has(targetThreadId);
  const activeReaderHolders = new Set<string>(activeReaderSlots.values());
  const activeNonBoundHolders = new Set<string>([...activeReviewerHolders, ...activeReaderHolders]);
  const allActiveThreadIds = new Set<string>();
  if (latestCoordinator !== null) allActiveThreadIds.add(latestCoordinator);
  if (latestMain !== null) allActiveThreadIds.add(latestMain);
  for (const holder of activeOwnerHolders) {
    allActiveThreadIds.add(holder);
  }
  for (const holder of activeNonBoundHolders) {
    allActiveThreadIds.add(holder);
  }

  if (leadLineCorrupt && latestLead === targetThreadId && !holdsOwnerSlot) {
    return { kind: "corrupt" };
  }
  const canBindAsReviewer = allowReviewer && holdsReviewerSlot;
  if (!holdsLeadSlot && !holdsOwnerSlot && !canBindAsReviewer) {
    for (const slot of corruptOwnerSlots) {
      if (priorOwnerHolders.get(slot)?.has(targetThreadId) === true) {
        return { kind: "corrupt" };
      }
    }
    return { kind: "active-unmatched", activeThreadIds: allActiveThreadIds };
  }

  if (
    activeReaderHolders.has(targetThreadId) ||
    ((holdsLeadSlot || holdsOwnerSlot) && holdsReviewerSlot)
  ) {
    return { kind: "role-conflict" };
  }

  const leadIdentityConflict =
    latestCoordinator !== null && latestMain !== null && latestCoordinator !== latestMain;
  const role: LongTaskMetaBinding["role"] = holdsLeadSlot
    ? "coordinator"
    : holdsOwnerSlot
      ? "owner"
      : "reviewer";
  const hasCorruptOwnerSlots = corruptOwnerSlots.size > 0;
  const owners: LongTaskBoundOwner[] = [];
  const reviewers: LongTaskBoundOwner[] = [];
  let hasExcludedOwners = false;

  if (role === "coordinator" && !leadIdentityConflict && !leadLineCorrupt) {
    for (const [slot, sessionId] of activeOwnerSlots.entries()) {
      if (sessionId === targetThreadId) {
        continue;
      }
      if (activeNonBoundHolders.has(sessionId)) {
        hasExcludedOwners = true;
        continue;
      }
      owners.push({ track: slot.slice("owner/".length), threadId: sessionId });
    }
    owners.sort((a, b) => a.track.localeCompare(b.track) || a.threadId.localeCompare(b.threadId));

    for (const [slot, sessionId] of activeReviewerSlots.entries()) {
      if (sessionId === targetThreadId) {
        continue;
      }
      if (activeReaderHolders.has(sessionId) || activeOwnerHolders.has(sessionId)) {
        hasExcludedOwners = true;
        continue;
      }
      const track = slot === "reviewer" ? "reviewer" : slot.slice("reviewer/".length);
      reviewers.push({ track, threadId: sessionId });
    }
    reviewers.sort(
      (a, b) => a.track.localeCompare(b.track) || a.threadId.localeCompare(b.threadId),
    );
  }

  const binding: LongTaskMetaBinding = {
    role,
    leadIdentityConflict,
    hasCorruptOwnerSlots,
    owners,
    ...(reviewers.length > 0 ? { reviewers } : {}),
    hasExcludedOwners,
  };

  if ((holdsOwnerSlot || canBindAsReviewer) && !holdsLeadSlot && !leadLineCorrupt) {
    const reliableLead =
      latestCoordinator !== null && latestMain !== null
        ? latestCoordinator === latestMain
          ? latestCoordinator
          : null
        : (latestCoordinator ?? latestMain);

    if (
      reliableLead !== null &&
      reliableLead !== targetThreadId &&
      !activeNonBoundHolders.has(reliableLead)
    ) {
      return { kind: "active-bound", coordinatorThreadId: reliableLead, binding };
    }
  }

  return { kind: "active-bound", binding };
}

async function resolveWorkspaceCurrentTask(wsName: string, wsReal: string, signal: AbortSignal) {
  const currentRead = await readRegularFile(NodePath.join(wsReal, "CURRENT"), signal);
  if (currentRead.kind === "missing") {
    return { kind: "none" as const };
  }
  if (currentRead.kind === "error" || currentRead.bytes.includes(0)) {
    return { kind: "error" as const };
  }

  const lines = splitPhysicalLines(currentRead.bytes.toString("utf8"));
  const rawTarget = lines[0];
  if (
    lines.length !== 1 ||
    rawTarget === undefined ||
    rawTarget.length === 0 ||
    hasForbiddenPathChars(rawTarget) ||
    !NodePath.isAbsolute(rawTarget) ||
    rawTarget.endsWith(NodePath.sep)
  ) {
    return { kind: "error" as const };
  }

  const segments = rawTarget.split(NodePath.sep);
  if (segments.includes("..") || segments.includes(".")) {
    return { kind: "error" as const };
  }

  const taskName = NodePath.basename(rawTarget);
  const rawParent = NodePath.dirname(rawTarget);
  if (
    NodePath.basename(rawParent) !== "active" ||
    NodePath.basename(NodePath.dirname(rawParent)) !== wsName
  ) {
    return { kind: "error" as const };
  }

  const activeDir = await statChildDir(wsReal, "active");
  if (activeDir.kind !== "ok") {
    return { kind: "error" as const };
  }

  // Allow ancestor OS/mount aliases (e.g. macOS /tmp -> /private/tmp, Linux /home/u -> /data0/u)
  // while still requiring rawParent to resolve to the exact verified wsReal/active directory.
  if (rawParent !== activeDir.path) {
    let resolvedParent: string;
    try {
      resolvedParent = await NodeFSP.realpath(rawParent);
    } catch {
      return { kind: "error" as const };
    }
    if (resolvedParent !== activeDir.path) {
      return { kind: "error" as const };
    }
  }

  const taskDir = await statChildDir(activeDir.path, taskName);
  if (taskDir.kind === "missing") {
    return { kind: "none" as const };
  }
  if (taskDir.kind !== "ok") {
    return { kind: "error" as const };
  }

  return { kind: "ok" as const, taskDir };
}

async function readTrustedHelper(
  helperPath: string,
  signal: AbortSignal,
): Promise<{ readonly helperReal: string; readonly identity: FileIdentity } | null> {
  const helperRead = await readRegularFile(helperPath, signal);
  if (helperRead.kind !== "ok") {
    return null;
  }
  const parentStat = await lstatBigInt(NodePath.dirname(helperPath));
  if (
    parentStat.kind !== "ok" ||
    !owned(parentStat.stat) ||
    parentStat.stat.isSymbolicLink() ||
    !parentStat.stat.isDirectory()
  ) {
    return null;
  }

  let helperReal: string;
  try {
    helperReal = await NodeFSP.realpath(helperPath);
  } catch {
    return null;
  }
  return { helperReal, identity: helperRead.identity };
}

function isBlankOrUntouchedTemplate(bodyLines: readonly string[]): boolean {
  let sawInitPlaceholder = false;
  let sawSubstantiveLine = false;
  let sawSubstantiveNonGoalLine = false;

  for (const rawLine of bodyLines) {
    const line = rawLine.trim();
    if (line.length === 0) {
      continue;
    }

    const bulletMatch = BULLET_FIELD_RE.exec(line);
    if (bulletMatch !== null) {
      const label = (bulletMatch[1] ?? "").trim();
      const value = (bulletMatch[2] ?? "").trim();
      if (value.length === 0) {
        continue;
      }
      if (INIT_TEMPLATE_PLACEHOLDERS.has(value)) {
        sawInitPlaceholder = true;
        continue;
      }
      sawSubstantiveLine = true;
      if (
        label !== "目标" &&
        label !== "目标与验收" &&
        label.toLowerCase() !== "goal" &&
        label.toLowerCase() !== "objective"
      ) {
        sawSubstantiveNonGoalLine = true;
      }
      continue;
    }

    if (INIT_TEMPLATE_PLACEHOLDERS.has(line)) {
      sawInitPlaceholder = true;
      continue;
    }
    sawSubstantiveLine = true;
    sawSubstantiveNonGoalLine = true;
  }

  return !sawSubstantiveLine || (sawInitPlaceholder && !sawSubstantiveNonGoalLine);
}

function parseHelperStateSummary(stdout: string, stateFilePath: string): ParsedStateSummary | null {
  if (stdout.length === 0 || /[\0\u2028\u2029\u0085]/.test(stdout)) {
    return null;
  }

  const lines = splitPhysicalLines(stdout);
  const firstLine = lines[0];
  if (lines.length < 3 || firstLine === undefined) {
    return null;
  }

  const headerMatch = CONSTRAINTS_HEADER_RE.exec(firstLine);
  if (headerMatch === null) {
    return null;
  }
  const startLine = Number(headerMatch[1]);
  const endLine = Number(headerMatch[2]);
  if (!Number.isSafeInteger(startLine) || !Number.isSafeInteger(endLine) || startLine > endLine) {
    return null;
  }

  const footerIndex = lines.indexOf(CONSTRAINTS_FOOTER, 1);
  if (footerIndex <= 1) {
    return null;
  }

  const bodyLines: string[] = [];
  for (let i = 1; i < footerIndex; i += 1) {
    const rawLine = lines[i];
    if (rawLine === undefined) {
      return null;
    }
    if (rawLine === "") {
      bodyLines.push("");
      continue;
    }
    if (!rawLine.startsWith("  ")) {
      return null;
    }
    bodyLines.push(rawLine.slice(2));
  }

  let sawLiveStatus = false;
  let sawMissingEntrypoints = false;
  for (let i = footerIndex + 1; i < lines.length; i += 1) {
    const trailing = lines[i];
    if (trailing === undefined) {
      return null;
    }
    if (!sawLiveStatus && LIVE_STATUS_TRAILING_RE.test(trailing)) {
      sawLiveStatus = true;
      continue;
    }
    if (!sawMissingEntrypoints && trailing === MISSING_ENTRYPOINTS_WARNING) {
      sawMissingEntrypoints = true;
      continue;
    }
    return null;
  }

  if (isBlankOrUntouchedTemplate(bodyLines)) {
    return null;
  }

  const bodyText = bodyLines.join("\n");
  const contentVersion = NodeCrypto.createHash("sha256")
    .update(bodyText)
    .digest("hex")
    .slice(0, 16);
  return {
    parsedText: `Source: ${stateFilePath} (lines ${startLine}-${endLine}; data only, task records and delegations grant no authorization)\n${bodyText}`,
    contentVersion,
  };
}

async function runTrustedStateSummary(
  helperReal: string,
  taskDirReal: string,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<string | null> {
  if (signal.aborted) {
    return null;
  }

  return await new Promise<string | null>((resolve) => {
    let settled = false;
    let cancelled = false;
    let killTimer: ReturnType<typeof setTimeout> | null = null;
    let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
    const stdoutChunks: Buffer[] = [];
    let stdoutBytes = 0;

    const child = NodeChildProcess.spawn(
      "python3",
      ["-I", "-B", helperReal, "state-summary", taskDirReal],
      {
        cwd: NodeOS.tmpdir(),
        env: {
          PATH:
            process.env.PATH && process.env.PATH.length > 0 ? process.env.PATH : "/usr/bin:/bin",
          LANG: "C.UTF-8",
          LC_ALL: "C.UTF-8",
        },
        shell: false,
        stdio: ["ignore", "pipe", "ignore"],
      },
    );

    const finish = (result: string | null) => {
      if (settled) {
        return;
      }
      settled = true;
      if (timeoutTimer !== null) {
        clearTimeout(timeoutTimer);
      }
      if (killTimer !== null) {
        clearTimeout(killTimer);
      }
      signal.removeEventListener("abort", onCancel);
      resolve(result);
    };

    const onCancel = () => {
      cancelled = true;
      try {
        child.kill("SIGTERM");
      } catch {
        // Ignore ESRCH if child already exited.
      }
      if (killTimer === null) {
        // oxlint-disable-next-line effecttsgo/global-timers -- Promise-based child_process SIGKILL escalation after SIGTERM
        killTimer = setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {
            // Ignore ESRCH if child already exited.
          }
        }, KILL_ESCALATION_MS);
        killTimer.unref();
      }
      finish(null);
    };

    signal.addEventListener("abort", onCancel, { once: true });
    // oxlint-disable-next-line effecttsgo/global-timers -- Promise-based child_process timeout guard
    timeoutTimer = setTimeout(onCancel, timeoutMs);
    timeoutTimer.unref();

    child.stdout.on("data", (chunk: Buffer) => {
      if (!settled) {
        stdoutBytes += chunk.length;
        stdoutChunks.push(chunk);
      }
    });

    child.once("error", () => finish(null));
    child.once("close", (code, exitSignal) => {
      if (settled || cancelled || exitSignal !== null || code !== 0) {
        finish(null);
        return;
      }
      const combined = Buffer.concat(stdoutChunks, stdoutBytes);
      finish(combined.includes(0) ? null : combined.toString("utf8"));
    });
  });
}

async function verifyPostRunConsistency(
  candidate: BoundCandidate,
  statePath: string,
  preState: FileIdentity,
  helperPath: string,
  preHelper: FileIdentity,
  threadId: string,
  allowReviewer: boolean,
  signal: AbortSignal,
): Promise<boolean> {
  const postHelper = await readTrustedHelper(helperPath, signal);
  if (postHelper === null || !sameFileIdentity(postHelper.identity, preHelper)) {
    return false;
  }

  const current = await resolveWorkspaceCurrentTask(candidate.wsName, candidate.wsReal, signal);
  if (
    current.kind !== "ok" ||
    current.taskDir.path !== candidate.taskDirReal ||
    current.taskDir.dev !== candidate.taskDirDev ||
    current.taskDir.ino !== candidate.taskDirIno
  ) {
    return false;
  }

  const meta = await readTaskFile(candidate.taskDirReal, "meta.md", "META.md", false, signal);
  if (meta.kind !== "ok" || meta.path !== candidate.metaPath || meta.bytes.includes(0)) {
    return false;
  }
  const postBinding = parseMetaBinding(meta.bytes.toString("utf8"), threadId, allowReviewer);
  if (
    postBinding.kind !== "active-bound" ||
    postBinding.coordinatorThreadId !== candidate.coordinatorThreadId ||
    !sameMetaBinding(postBinding.binding, candidate.binding)
  ) {
    return false;
  }

  const state = await readTaskFile(candidate.taskDirReal, "state.md", "STATE.md", true, signal);
  return (
    state.kind === "ok" && state.path === statePath && sameFileIdentity(state.identity, preState)
  );
}

/** @internal */
export async function readLongTaskContextWithOptions(
  input: ReadLongTaskContextInput,
  options?: LongTaskContextInternalOptions,
): Promise<ReadLongTaskContextResult> {
  if (
    input.signal.aborted ||
    input.root.length === 0 ||
    hasForbiddenPathChars(input.root) ||
    !NodePath.isAbsolute(input.root) ||
    input.helper.length === 0 ||
    hasForbiddenPathChars(input.helper) ||
    !NodePath.isAbsolute(input.helper) ||
    input.helper.endsWith(NodePath.sep)
  ) {
    return { status: "unavailable" };
  }

  if (
    input.threadId.length === 0 ||
    input.threadId !== input.threadId.trim() ||
    hasForbiddenPathChars(input.threadId)
  ) {
    return { status: "none" };
  }

  const trimmedRoot = stripTrailingSlashes(input.root);
  const rootLstat = await lstatBigInt(trimmedRoot);
  if (rootLstat.kind === "missing") {
    return { status: "none" };
  }
  if (
    rootLstat.kind !== "ok" ||
    !owned(rootLstat.stat) ||
    rootLstat.stat.isSymbolicLink() ||
    !rootLstat.stat.isDirectory()
  ) {
    return { status: "unavailable" };
  }

  let rootReal: string;
  try {
    rootReal = await NodeFSP.realpath(trimmedRoot);
  } catch {
    return { status: "unavailable" };
  }

  const workspacesDir = await statChildDir(rootReal, "workspaces");
  if (workspacesDir.kind === "missing") {
    return { status: "none" };
  }
  if (workspacesDir.kind !== "ok") {
    return { status: "unavailable" };
  }

  let entries: NodeFS.Dirent[];
  try {
    entries = await NodeFSP.readdir(workspacesDir.path, { withFileTypes: true });
  } catch {
    return { status: "unavailable" };
  }

  const candidates: BoundCandidate[] = [];
  const otherActiveWorkspaceThreads = new Set<string>();
  let sawRoleConflict = false;
  let sawIntegrityFailure = false;

  for (const entry of entries) {
    if (input.signal.aborted) {
      return { status: "unavailable" };
    }
    // Only directories can contain CURRENT. A regular file beside them (such as
    // an archive notice) has no binding. Still fail closed on links or special files.
    if (entry.isFile()) continue;
    const wsName = entry.name;
    if (wsName === "." || wsName === ".." || hasForbiddenPathChars(wsName)) {
      sawIntegrityFailure = true;
      continue;
    }

    const wsDir = await statChildDir(workspacesDir.path, wsName);
    if (wsDir.kind === "missing") {
      continue;
    }
    if (wsDir.kind === "error") {
      sawIntegrityFailure = true;
      continue;
    }

    const current = await resolveWorkspaceCurrentTask(wsName, wsDir.path, input.signal);
    if (current.kind === "none") {
      continue;
    }
    if (current.kind === "error") {
      sawIntegrityFailure = true;
      continue;
    }

    const meta = await readTaskFile(
      current.taskDir.path,
      "meta.md",
      "META.md",
      false,
      input.signal,
    );
    if (meta.kind !== "ok" || meta.bytes.includes(0)) {
      sawIntegrityFailure = true;
      continue;
    }

    const binding = parseMetaBinding(
      meta.bytes.toString("utf8"),
      input.threadId,
      input.allowReviewer === true,
    );
    if (binding.kind === "active-bound") {
      const candidate: BoundCandidate =
        binding.coordinatorThreadId !== undefined
          ? {
              wsName,
              wsReal: wsDir.path,
              taskDirReal: current.taskDir.path,
              taskDirDev: current.taskDir.dev,
              taskDirIno: current.taskDir.ino,
              metaPath: meta.path,
              coordinatorThreadId: binding.coordinatorThreadId,
              binding: binding.binding,
            }
          : {
              wsName,
              wsReal: wsDir.path,
              taskDirReal: current.taskDir.path,
              taskDirDev: current.taskDir.dev,
              taskDirIno: current.taskDir.ino,
              metaPath: meta.path,
              binding: binding.binding,
            };
      candidates.push(candidate);
    } else if (binding.kind === "active-unmatched") {
      for (const activeId of binding.activeThreadIds) {
        otherActiveWorkspaceThreads.add(activeId);
      }
    } else if (binding.kind === "role-conflict") {
      sawRoleConflict = true;
    } else if (binding.kind === "corrupt") {
      sawIntegrityFailure = true;
    }
  }

  if (input.signal.aborted) {
    return { status: "unavailable" };
  }
  if (candidates.length > 1 || sawRoleConflict) {
    return { status: "ambiguous" };
  }
  if (sawIntegrityFailure) {
    return { status: "unavailable" };
  }
  const bound = candidates[0];
  if (bound === undefined) {
    return { status: "none" };
  }

  const helper = await readTrustedHelper(input.helper, input.signal);
  if (helper === null) {
    return { status: "unavailable" };
  }

  const state = await readTaskFile(bound.taskDirReal, "state.md", "STATE.md", true, input.signal);
  if (state.kind !== "ok") {
    return { status: "unavailable" };
  }

  const cacheKey = `${state.path}\0${helper.helperReal}`;
  let summary = lookupCachedSummary(cacheKey, state.identity, helper.identity);

  if (summary === null) {
    const rawSummary = await runTrustedStateSummary(
      helper.helperReal,
      bound.taskDirReal,
      input.signal,
      options?.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    );
    if (rawSummary === null) {
      return { status: "unavailable" };
    }

    summary = parseHelperStateSummary(rawSummary, state.path);
    if (summary === null) {
      return { status: "unavailable" };
    }

    const consistent = await verifyPostRunConsistency(
      bound,
      state.path,
      state.identity,
      input.helper,
      helper.identity,
      input.threadId,
      input.allowReviewer === true,
      input.signal,
    );
    if (!consistent) {
      return { status: "unavailable" };
    }

    storeCachedSummary(cacheKey, state.identity, helper.identity, summary);
  }

  const updatedAtOption = DateTime.make(state.identity.mtimeMs);
  if (Option.isNone(updatedAtOption)) {
    return { status: "unavailable" };
  }
  const updatedAt = DateTime.formatIso(updatedAtOption.value);

  let resolvedBinding = bound.binding;
  if (otherActiveWorkspaceThreads.size > 0) {
    let excluded = resolvedBinding.hasExcludedOwners;
    let filteredOwners = resolvedBinding.owners;
    if (resolvedBinding.owners.length > 0) {
      filteredOwners = resolvedBinding.owners.filter(
        (owner) => !otherActiveWorkspaceThreads.has(owner.threadId),
      );
      if (filteredOwners.length !== resolvedBinding.owners.length) {
        excluded = true;
      }
    }
    let filteredReviewers = resolvedBinding.reviewers;
    if (filteredReviewers !== undefined && filteredReviewers.length > 0) {
      const nextReviewers = filteredReviewers.filter(
        (reviewer) => !otherActiveWorkspaceThreads.has(reviewer.threadId),
      );
      if (nextReviewers.length !== filteredReviewers.length) {
        excluded = true;
      }
      filteredReviewers = nextReviewers.length > 0 ? nextReviewers : undefined;
    }
    if (
      excluded !== resolvedBinding.hasExcludedOwners ||
      filteredOwners !== resolvedBinding.owners ||
      filteredReviewers !== resolvedBinding.reviewers
    ) {
      const { reviewers: _prevReviewers, ...baseBinding } = resolvedBinding;
      resolvedBinding = {
        ...baseBinding,
        owners: filteredOwners,
        ...(filteredReviewers === undefined ? {} : { reviewers: filteredReviewers }),
        hasExcludedOwners: excluded,
      };
    }
  }

  if (bound.coordinatorThreadId !== undefined) {
    return {
      status: "bound",
      text: summary.parsedText,
      updatedAt,
      directory: bound.taskDirReal,
      contentVersion: summary.contentVersion,
      coordinatorThreadId: bound.coordinatorThreadId,
      binding: resolvedBinding,
    };
  }
  return {
    status: "bound",
    text: summary.parsedText,
    updatedAt,
    directory: bound.taskDirReal,
    contentVersion: summary.contentVersion,
    binding: resolvedBinding,
  };
}

export async function readLongTaskContext(
  input: ReadLongTaskContextInput,
): Promise<ReadLongTaskContextResult> {
  return await readLongTaskContextWithOptions(input);
}
