import { ThreadId, type OrchestrationV2ThreadShell } from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type { DirectHumanThreadMessage, ProjectionStoreV2Error } from "./ProjectionStore.ts";
import { MCP_APP_MODEL_CONTEXT_MAX_BYTES } from "../mcpApps/McpAppModelContext.ts";
import { readLongTaskContext, type ReadLongTaskContextResult } from "./LongTaskContextSource.ts";
import {
  resolveRuntimePromptSlot,
  shouldLogRuntimePromptWarning,
  type RuntimePromptSlot,
} from "./RuntimePrompts.ts";
import {
  evaluateLongTaskTiming,
  formatCompactLongTaskTimingFeedback,
  formatLongTaskTimingFeedback,
  isLocallyIsolatedThread,
  resolveVerifiedAncestorsWithinTwoHops,
  verifyLocalDescendantLineage,
  type LongTaskTimingStore,
  type LongTaskTimingThread,
  type LongTaskTimingThresholds,
  type LongTaskTimingTrigger,
} from "./LongTaskTiming.ts";

type Prompt = Pick<
  ProviderAdapter.ProviderAdapterV2SteerInput,
  "threadId" | "message" | "appContext"
> & {
  readonly providerThread: Pick<
    ProviderAdapter.ProviderAdapterV2TurnInput["providerThread"],
    "pendingBackgroundTasks"
  >;
  readonly runOrdinal?: number;
  readonly inlineContextLength?: number;
  readonly resume?: boolean;
};
type Note = NonNullable<Prompt["appContext"]>[number];
type Store = LongTaskTimingStore & {
  readonly getThread: (id: ThreadId) => Effect.Effect<LongTaskTimingThread, ProjectionStoreV2Error>;
  readonly getThreadShell: (
    id: ThreadId,
  ) => Effect.Effect<
    Pick<OrchestrationV2ThreadShell, "latestUserAuthoredMessageAt"> | null,
    ProjectionStoreV2Error
  >;
  readonly listDirectHumanMessages?: (
    threadId: ThreadId,
  ) => Effect.Effect<ReadonlyArray<DirectHumanThreadMessage>, ProjectionStoreV2Error>;
};

export interface MakeLongTaskContextOptions {
  readonly now?: () => number;
  readonly timingThresholds?: Partial<LongTaskTimingThresholds>;
}

const CODEX_SINGLE_NOTE_MAX_BYTES = 4000;
const ANCHOR_KEY_PREFIX = "t3_current_task_";
const SIGNAL_KEY = "t3_task_signal";
const HUMAN_TURN_KEY = "t3_human_turn";
const RUNTIME_EVENT_KEY = "t3_runtime_event";
const REVIEW_PARENT_USER_KEY_PREFIX = "t3_review_parent_user_";
const REVIEW_PARENT_USER_MAX_BYTES = 8000;
const REVIEW_PARENT_USER_RECENT_COUNT = 4;
const MINIMAL_TIMING_POINTER = "执行反馈：有待核对异常，运行 audit timing 查看。";
const ANCHOR_OVERFLOW_NOTICE =
  "任务快照超过宿主上下文容量。旧快照可能失效，执行前回到当前任务 state.md 核实有效约束与最新修订。";

function escapeNoteXml(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function isDirectHumanMessage(message: Prompt["message"]): boolean {
  return (
    message.createdBy === "user" &&
    (message.creationSource === "web" || message.creationSource === "mobile") &&
    message.scheduledTaskId == null &&
    message.senderThreadId == null &&
    message.delegatedCompletion !== true
  );
}

// A single Codex additionalContext value is limited to 4,000 bytes. Split UTF-8
// on scalar boundaries.
function splitIntoChunkNotes(
  escaped: string,
  delivery: "anchor" | "current",
  keyForIndex: (index: number) => string,
): ReadonlyArray<Note> {
  const notes: Note[] = [];
  let block = "";
  let size = 0;
  for (const scalar of escaped) {
    const bytes = Buffer.byteLength(scalar);
    if (size + bytes > CODEX_SINGLE_NOTE_MAX_BYTES) {
      notes.push({ key: keyForIndex(notes.length), text: block, delivery });
      block = "";
      size = 0;
    }
    block += scalar;
    size += bytes;
  }
  if (block) {
    notes.push({ key: keyForIndex(notes.length), text: block, delivery });
  }
  return notes;
}

function taskSnapshotNotes(
  anchorText: string,
  delivery: "anchor" | "current",
): {
  readonly notes: ReadonlyArray<Note>;
  readonly usedBytes: number;
} {
  const escaped = escapeNoteXml(anchorText);
  const bytes = Buffer.byteLength(escaped);
  if (bytes > MCP_APP_MODEL_CONTEXT_MAX_BYTES) {
    const overflowEscaped = escapeNoteXml(ANCHOR_OVERFLOW_NOTICE);
    return {
      notes: [{ key: `${ANCHOR_KEY_PREFIX}0`, text: overflowEscaped, delivery }],
      usedBytes: Buffer.byteLength(overflowEscaped),
    };
  }
  return {
    notes: splitIntoChunkNotes(escaped, delivery, (index) => `${ANCHOR_KEY_PREFIX}${index}`),
    usedBytes: bytes,
  };
}

function signalNotes(signalText: string, maxBytes: number): ReadonlyArray<Note> {
  const escaped = escapeNoteXml(signalText);
  if (escaped.length === 0 || Buffer.byteLength(escaped) > maxBytes) {
    return [];
  }
  return splitIntoChunkNotes(escaped, "current", (index) =>
    index === 0 ? SIGNAL_KEY : `${SIGNAL_KEY}_${index}`,
  );
}

function fitTransientSignal(
  otherSignals: ReadonlyArray<string>,
  timingCandidates: ReadonlyArray<string | undefined>,
  remainingBytes: number,
): ReadonlyArray<Note> {
  if (remainingBytes <= 0) {
    return [];
  }
  const hasTiming = timingCandidates.some((candidate) => candidate !== undefined);
  const candidates: string[] = [];

  if (hasTiming) {
    for (const timing of timingCandidates) {
      if (timing === undefined) continue;
      candidates.push([...otherSignals, timing].join("\n"));
    }
    if (otherSignals.length > 0) {
      for (const timing of timingCandidates) {
        if (timing === undefined) continue;
        candidates.push(timing);
      }
      candidates.push(otherSignals.join("\n"));
    }
  } else if (otherSignals.length > 0) {
    candidates.push(otherSignals.join("\n"));
  }

  for (const candidate of candidates) {
    const notes = signalNotes(candidate, remainingBytes);
    if (notes.length > 0) {
      return notes;
    }
  }
  return [];
}

function formatChunkShrinkNotice(previousCount: number, currentCount: number): string {
  const firstRetired = `${ANCHOR_KEY_PREFIX}${currentCount}`;
  const lastRetired = `${ANCHOR_KEY_PREFIX}${previousCount - 1}`;
  const retiredRange =
    firstRetired === lastRetired ? firstRetired : `${firstRetired}..${lastRetired}`;
  return `当前有效约束已更新且分块由 ${previousCount} 块缩减为 ${currentCount} 块，旧分块 ${retiredRange} 已失效，请以本次最新约束为准。`;
}

function truncateUnicodeScalarsHeadTail(text: string, maxBytes: number, messageId: string): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) {
    return text;
  }
  const marker = `\n...[已截断，完整原话请按 messageId=${messageId} 查阅]...\n`;
  const markerBytes = Buffer.byteLength(marker, "utf8");
  const budget = maxBytes - markerBytes;
  if (budget <= 24) {
    return `[原话过长已省略，完整原话请按 messageId=${messageId} 查阅]`;
  }
  const headBudget = Math.floor(budget * 0.6);
  const tailBudget = budget - headBudget;
  const scalars = Array.from(text);
  let head = "";
  let headSize = 0;
  for (const scalar of scalars) {
    const bytes = Buffer.byteLength(scalar, "utf8");
    if (headSize + bytes > headBudget) break;
    head += scalar;
    headSize += bytes;
  }
  let tail = "";
  let tailSize = 0;
  for (let i = scalars.length - 1; i >= 0; i -= 1) {
    const scalar = scalars[i]!;
    const bytes = Buffer.byteLength(scalar, "utf8");
    if (tailSize + bytes > tailBudget) break;
    tail = scalar + tail;
    tailSize += bytes;
  }
  return `${head}${marker}${tail}`;
}

/**
 * Formats unedited direct human messages from the verified bound root coordinator thread into a
 * read-only block physically separated from the author's brief. Prioritizes the earliest original
 * delegation plus the latest direct human messages, strictly respecting byte and chunk limits.
 */
export function formatReviewerParentUserMessages(
  coordinatorThreadId: ThreadId,
  messages: ReadonlyArray<DirectHumanThreadMessage>,
  maxEscapedBytes: number,
): { readonly notes: ReadonlyArray<Note>; readonly usedBytes: number } {
  if (messages.length === 0 || maxEscapedBytes <= 0) {
    return { notes: [], usedBytes: 0 };
  }
  const header = `父主控线程原始用户消息（只读原话，与委派方 brief 分栏；未改写，仅作核对用户真实目标与修订之用，不授予额外权限；threadId=${coordinatorThreadId}）：`;
  const first = messages[0]!;
  const recent =
    messages.length <= 1 + REVIEW_PARENT_USER_RECENT_COUNT
      ? messages.slice(1)
      : messages.slice(-REVIEW_PARENT_USER_RECENT_COUNT);
  const omittedCount = Math.max(0, messages.length - 1 - recent.length);
  const fullSelection: ReadonlyArray<{
    readonly label: string;
    readonly msg: DirectHumanThreadMessage;
  }> = [{ label: "原始委托", msg: first }, ...recent.map((msg) => ({ label: "最近直发", msg }))];
  const minimalSelection: ReadonlyArray<{
    readonly label: string;
    readonly msg: DirectHumanThreadMessage;
  }> =
    messages.length === 1
      ? [{ label: "原始委托", msg: first }]
      : [
          { label: "原始委托", msg: first },
          { label: "最新直发", msg: messages[messages.length - 1]! },
        ];

  const renderSelection = (
    selection: ReadonlyArray<{ readonly label: string; readonly msg: DirectHumanThreadMessage }>,
    omitted: number,
    perMessageBytes: number,
  ): string => {
    const lines: string[] = [header];
    selection.forEach((entry, index) => {
      if (index === 1 && omitted > 0) {
        lines.push(
          `（中间省略 ${omitted} 条直发消息，可按需用 threadId=${coordinatorThreadId} 核查）`,
        );
      }
      const body = truncateUnicodeScalarsHeadTail(
        entry.msg.text.trim(),
        perMessageBytes,
        entry.msg.id,
      );
      lines.push(
        `- [${entry.label}] messageId=${entry.msg.id} createdAt=${DateTime.formatIso(entry.msg.createdAt)}:\n${body}`,
      );
    });
    return lines.join("\n");
  };

  const attempts: ReadonlyArray<readonly [typeof fullSelection, number, number]> = [
    [fullSelection, omittedCount, 1200],
    [fullSelection, omittedCount, 600],
    [fullSelection, omittedCount, 300],
    [minimalSelection, Math.max(0, messages.length - minimalSelection.length), 300],
    [minimalSelection, Math.max(0, messages.length - minimalSelection.length), 120],
    [minimalSelection, Math.max(0, messages.length - minimalSelection.length), 0],
  ];

  for (const [selection, omitted, perMessageBytes] of attempts) {
    const rendered = renderSelection(selection, omitted, perMessageBytes);
    const escaped = escapeNoteXml(rendered);
    const usedBytes = Buffer.byteLength(escaped, "utf8");
    if (usedBytes <= maxEscapedBytes) {
      return {
        notes: splitIntoChunkNotes(
          escaped,
          "current",
          (index) => `${REVIEW_PARENT_USER_KEY_PREFIX}${index}`,
        ),
        usedBytes,
      };
    }
  }
  return { notes: [], usedBytes: 0 };
}

export function makeLongTaskContext(
  store: Store,
  env: Readonly<Record<string, string | undefined>> = process.env,
  read = readLongTaskContext,
  options?: MakeLongTaskContextOptions,
) {
  const home = env.HOME;
  const enabled = env.T3CODE_LONG_TASK_CONTEXT?.trim() === "1" && home?.startsWith("/");
  const root =
    env.T3CODE_LONG_TASK_ROOT || env.CODEX_LONG_TASK_ROOT || home + "/caodong_work/long-tasks";
  const helper = home + "/.agents/skills/engineering-workflow/scripts/task_context_helper.py";
  // Track semantic anchor identity & chunk count per bound thread (decoupled from whole-file mtime).
  // Timing anomalies are always computed live from projection state.
  const observed = new Map<
    ThreadId,
    {
      readonly directory: string;
      readonly version: string;
      readonly anchorChunkCount: number;
    }
  >();

  const loadSlot = (slot: RuntimePromptSlot) =>
    Effect.promise(() => resolveRuntimePromptSlot(slot, env)).pipe(
      Effect.tap((resolved) =>
        shouldLogRuntimePromptWarning(resolved.path, resolved.warning)
          ? Effect.logWarning(resolved.warning)
          : Effect.void,
      ),
    );

  const resolveBoundForFormalReview = (thread: LongTaskTimingThread) =>
    Effect.gen(function* () {
      const directResult = yield* Effect.tryPromise({
        try: (signal) => read({ root, helper, threadId: thread.id, allowReviewer: true, signal }),
        catch: () => "task-snapshot-unavailable" as const,
      });
      if (directResult.status === "ambiguous") {
        return { kind: "ambiguous" as const };
      }
      if (directResult.status === "bound") {
        let verifiedCoordinatorId: ThreadId | undefined;
        if (directResult.coordinatorThreadId !== undefined) {
          const candidateCoordId = ThreadId.make(directResult.coordinatorThreadId);
          const coordThread = yield* store
            .findThread(candidateCoordId)
            .pipe(Effect.orElseSucceed(() => null));
          if (coordThread !== null && isLocallyIsolatedThread(coordThread, candidateCoordId)) {
            const lineageStatus = yield* verifyLocalDescendantLineage({
              store,
              ancestorThreadId: candidateCoordId,
              targetThread: thread,
            });
            if (lineageStatus === "verified") {
              verifiedCoordinatorId = candidateCoordId;
            }
          }
        }
        return {
          kind: "bound" as const,
          snapshot: directResult,
          ...(verifiedCoordinatorId === undefined ? {} : { verifiedCoordinatorId }),
        };
      }
      if (directResult.status === "unavailable") {
        return { kind: "unavailable" as const };
      }

      // Not explicitly listed in meta.md: walk verified 1-2 hop local ancestors to find bound root coordinator.
      const ancestors = yield* resolveVerifiedAncestorsWithinTwoHops({ store, thread });
      const matched: Array<{
        readonly snapshot: Extract<ReadLongTaskContextResult, { readonly status: "bound" }>;
        readonly coordinatorThreadId: ThreadId;
      }> = [];
      for (const ancestor of ancestors) {
        const ancestorResult = yield* Effect.tryPromise({
          try: (signal) => read({ root, helper, threadId: ancestor.id, signal }),
          catch: () => "task-snapshot-unavailable" as const,
        });
        if (ancestorResult.status === "ambiguous") {
          return { kind: "ambiguous" as const };
        }
        if (
          ancestorResult.status === "bound" &&
          ancestorResult.binding?.role === "coordinator" &&
          !ancestorResult.binding.leadIdentityConflict
        ) {
          matched.push({ snapshot: ancestorResult, coordinatorThreadId: ancestor.id });
        }
      }
      if (matched.length === 0) {
        return { kind: "none" as const };
      }
      const uniqueDirs = new Set(matched.map((entry) => entry.snapshot.directory));
      if (uniqueDirs.size > 1) {
        return { kind: "ambiguous" as const };
      }
      return {
        kind: "bound" as const,
        snapshot: matched[0]!.snapshot,
        verifiedCoordinatorId: matched[0]!.coordinatorThreadId,
      };
    });

  const prepare = <T extends Prompt>(driver: string, input: T): Effect.Effect<T> => {
    if (
      !enabled ||
      !root.startsWith("/") ||
      input.resume ||
      !["codex", "claudeAgent", "antigravity", "acpRegistry", "opencode", "pi"].includes(driver)
    ) {
      return Effect.succeed(input);
    }
    const taskRequest = input.message.taskContextRequest;
    const hasTaskContextRequest = taskRequest !== undefined;
    const text = input.message.text.slice(input.inlineContextLength ?? 0);
    if (
      !hasTaskContextRequest &&
      (text.trimStart().startsWith("/") || (!text.trim() && !input.message.attachments.length))
    ) {
      return Effect.succeed(input);
    }
    const id = input.threadId;
    const attach = (notes: ReadonlyArray<Note>): T =>
      notes.length === 0
        ? input
        : {
            ...input,
            appContext: [...(input.appContext ?? []), ...notes],
          };
    const directHuman = isDirectHumanMessage(input.message);

    // Slice 1: Ordinary direct human chat defaults to OFF — short-circuit BEFORE reading task
    // directory, preparing constraints, or computing timing. Inject only the single unified
    // `human_turn` short reminder (from hot-reloaded runtime-prompts.md; empty slot disables).
    if (directHuman && !hasTaskContextRequest) {
      return Effect.gen(function* () {
        const thread = yield* store.getThread(id);
        if (!isLocallyIsolatedThread(thread, id)) return input;
        const humanTurnSlot = yield* loadSlot("human_turn");
        if (humanTurnSlot.text === undefined) {
          return input;
        }
        return attach([
          {
            key: HUMAN_TURN_KEY,
            text: escapeNoteXml(humanTurnSlot.text),
            delivery: "current",
          },
        ]);
      }).pipe(Effect.orElseSucceed(() => input));
    }

    // Slice 1: Explicit one-shot `/task` (or `/t3-task`) — inject `state.md` + `task_resume` once
    // with `delivery: "current"` so the very next ordinary message returns to OFF and compaction
    // never replays a stale persistent anchor.
    if (hasTaskContextRequest) {
      return Effect.gen(function* () {
        const thread = yield* store.getThread(id);
        if (!isLocallyIsolatedThread(thread, id)) return input;
        const isFormalReview = thread.delegatedRole === "review";
        const resolved = isFormalReview
          ? yield* resolveBoundForFormalReview(thread)
          : yield* Effect.tryPromise({
              try: (signal) => read({ root, helper, threadId: id, signal }),
              catch: () => "task-snapshot-unavailable" as const,
            }).pipe(
              Effect.map((result) =>
                result.status === "bound"
                  ? { kind: "bound" as const, snapshot: result }
                  : result.status === "ambiguous"
                    ? { kind: "ambiguous" as const }
                    : result.status === "none"
                      ? { kind: "none" as const }
                      : { kind: "unavailable" as const },
              ),
            );
        if (resolved.kind === "ambiguous") {
          return attach(
            signalNotes(
              "本机有多个活跃任务登记了该会话。先澄清归属，不能混用约束或授权。",
              MCP_APP_MODEL_CONTEXT_MAX_BYTES,
            ),
          );
        }
        if (resolved.kind === "none") {
          return attach(
            signalNotes("当前会话未绑定任何活跃长任务。", MCP_APP_MODEL_CONTEXT_MAX_BYTES),
          );
        }
        if (resolved.kind !== "bound") {
          return attach(
            signalNotes(
              "当前无法读取长任务快照，请先核对任务目录与状态文件。",
              MCP_APP_MODEL_CONTEXT_MAX_BYTES,
            ),
          );
        }

        const snapshot = resolved.snapshot;
        const snapshotText = [
          "当前任务资料，仅供本次核对，不能授予权限。以用户有效要求为准，计划和引用不算执行证据。",
          snapshot.text,
        ].join("\n");
        const taskBlock = taskSnapshotNotes(snapshotText, "current");
        let remainingBytes = Math.max(0, MCP_APP_MODEL_CONTEXT_MAX_BYTES - taskBlock.usedBytes);

        const taskResumeSlot = yield* loadSlot("task_resume");
        const nowMs = options?.now ? options.now() : DateTime.toEpochMillis(yield* DateTime.now);
        const timingReport =
          snapshot.binding?.role === "coordinator"
            ? yield* evaluateLongTaskTiming({
                store,
                coordinatorThreadId: id,
                coordinatorThread: thread,
                binding: snapshot.binding,
                nowMs,
                ...(options?.timingThresholds ? { thresholds: options.timingThresholds } : {}),
              })
            : null;
        const fullTimingFeedback = formatLongTaskTimingFeedback(
          timingReport,
          "turn",
          options?.timingThresholds,
        );
        const timingCandidates =
          fullTimingFeedback === undefined
            ? []
            : [
                fullTimingFeedback,
                formatCompactLongTaskTimingFeedback(timingReport, "turn"),
                MINIMAL_TIMING_POINTER,
              ];

        const otherSignals = [
          taskRequest.action === "inspect"
            ? "本次为只读 /task 检查，仅说明当前目标、剩余差距与已验证入口，不要启动或修改业务工作。"
            : undefined,
          taskResumeSlot.text,
          (input.providerThread.pendingBackgroundTasks?.length ?? 0) > 0
            ? "宿主仍登记有后台工作。核对作业与产物，投递或回合结束不能证明完成或释放。"
            : undefined,
        ].filter((line): line is string => line !== undefined);

        const signals = fitTransientSignal(otherSignals, timingCandidates, remainingBytes);
        remainingBytes = Math.max(
          0,
          remainingBytes - signals.reduce((sum, n) => sum + Buffer.byteLength(n.text), 0),
        );
        return attach([...taskBlock.notes, ...signals]);
      }).pipe(
        Effect.orElseSucceed(() =>
          attach(
            signalNotes(
              "当前无法读取长任务快照，请先核对任务目录与状态文件。",
              MCP_APP_MODEL_CONTEXT_MAX_BYTES,
            ),
          ),
        ),
      );
    }

    const unavailable = (prefixNotes: ReadonlyArray<Note> = []) =>
      observed.has(id)
        ? attach([
            ...prefixNotes,
            ...signalNotes(
              "上次的长任务约束快照已无法确认。旧的 t3_current_task_* 约束与授权均视为失效，不要沿用旧授权，回到任务根核对当前范围。",
              Math.max(
                0,
                MCP_APP_MODEL_CONTEXT_MAX_BYTES -
                  prefixNotes.reduce((sum, note) => sum + Buffer.byteLength(note.text), 0),
              ),
            ),
          ])
        : attach(prefixNotes);

    // Non-direct-human turns (child callbacks, scheduled patrols, delegated owners, formal reviewers).
    let resolvedEventNotes: ReadonlyArray<Note> = [];
    return Effect.gen(function* () {
      const thread = yield* store.getThread(id);
      if (!isLocallyIsolatedThread(thread, id)) return input;

      // Hot-reloaded collaboration event slots fire BEFORE meta.md binding checks so unbound
      // threads still receive callback_milestone / review_followup / writer_revision.
      const isCallbackMilestone = input.message.delegatedCompletion === true;
      const isInitialDelegatedTurn =
        thread.lineage.relationshipToParent === "subagent" && input.runOrdinal === 1;
      const isAgentFollowup =
        !isCallbackMilestone && input.message.senderThreadId != null && !isInitialDelegatedTurn;
      const eventSlot: RuntimePromptSlot | undefined = isCallbackMilestone
        ? "callback_milestone"
        : isAgentFollowup
          ? thread.delegatedRole === "review"
            ? "review_followup"
            : "writer_revision"
          : undefined;
      const eventSlotResult = eventSlot === undefined ? undefined : yield* loadSlot(eventSlot);
      const eventNotes: ReadonlyArray<Note> =
        eventSlotResult?.text === undefined
          ? []
          : [
              {
                key: RUNTIME_EVENT_KEY,
                text: escapeNoteXml(eventSlotResult.text),
                delivery: "current",
              },
            ];
      resolvedEventNotes = eventNotes;
      const eventBytes = eventNotes.reduce((sum, note) => sum + Buffer.byteLength(note.text), 0);

      // Slice 3: Formal `role="review"` threads — unblock reviewer binding, resolve bound root
      // coordinator via verified 1-2 hop lineage, and inject unedited direct human messages in a
      // physically separate read-only block (zero git calls).
      if (thread.delegatedRole === "review") {
        const resolved = yield* resolveBoundForFormalReview(thread);
        if (resolved.kind === "ambiguous") {
          return attach([
            ...eventNotes,
            ...signalNotes(
              "本机有多个活跃任务登记了该会话。先澄清归属，不能混用约束或授权。",
              Math.max(0, MCP_APP_MODEL_CONTEXT_MAX_BYTES - eventBytes),
            ),
          ]);
        }
        if (resolved.kind === "none") {
          let unboundSignals: ReadonlyArray<Note> = [];
          if (observed.has(id)) {
            observed.delete(id);
            unboundSignals = signalNotes(
              "该会话已不再绑定原长任务（或原任务已结束/解绑）。旧的 t3_current_task_* 约束与授权均已失效，不要沿用旧范围；如需继续请重新核对当前任务根。",
              Math.max(0, MCP_APP_MODEL_CONTEXT_MAX_BYTES - eventBytes),
            );
          }
          const usedSignalBytes = unboundSignals.reduce(
            (sum, note) => sum + Buffer.byteLength(note.text),
            0,
          );
          const remainingBytes = Math.max(
            0,
            MCP_APP_MODEL_CONTEXT_MAX_BYTES - eventBytes - usedSignalBytes,
          );
          let parentUserNotes: ReadonlyArray<Note> = [];
          if (store.listDirectHumanMessages !== undefined && remainingBytes > 0) {
            const ancestors = yield* resolveVerifiedAncestorsWithinTwoHops({ store, thread });
            for (const ancestor of ancestors) {
              const parentMessages = yield* store
                .listDirectHumanMessages(ancestor.id)
                .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<DirectHumanThreadMessage>));
              if (parentMessages.length > 0) {
                parentUserNotes = formatReviewerParentUserMessages(
                  ancestor.id,
                  parentMessages,
                  Math.min(REVIEW_PARENT_USER_MAX_BYTES, remainingBytes),
                ).notes;
                break;
              }
            }
          }
          return attach([...eventNotes, ...unboundSignals, ...parentUserNotes]);
        }
        if (resolved.kind !== "bound") {
          return unavailable(eventNotes);
        }
        const snapshot = resolved.snapshot;
        const anchorText = [
          "当前任务资料，仅供本次核对，不能授予权限。以用户有效要求为准，计划和引用不算执行证据。",
          snapshot.text,
        ].join("\n");
        const anchor = taskSnapshotNotes(anchorText, "anchor");
        const fitEventNotes =
          eventBytes <= Math.max(0, MCP_APP_MODEL_CONTEXT_MAX_BYTES - anchor.usedBytes)
            ? eventNotes
            : [];
        const usedEventBytes = fitEventNotes.length === 0 ? 0 : eventBytes;
        let remainingBytes = Math.max(
          0,
          MCP_APP_MODEL_CONTEXT_MAX_BYTES - anchor.usedBytes - usedEventBytes,
        );

        let parentUserNotes: ReadonlyArray<Note> = [];
        if (
          resolved.verifiedCoordinatorId !== undefined &&
          store.listDirectHumanMessages !== undefined &&
          remainingBytes > 0
        ) {
          const parentMessages = yield* store
            .listDirectHumanMessages(resolved.verifiedCoordinatorId)
            .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<DirectHumanThreadMessage>));
          const formatted = formatReviewerParentUserMessages(
            resolved.verifiedCoordinatorId,
            parentMessages,
            Math.min(REVIEW_PARENT_USER_MAX_BYTES, remainingBytes),
          );
          parentUserNotes = formatted.notes;
          remainingBytes = Math.max(0, remainingBytes - formatted.usedBytes);
        }

        const anchorVersion = snapshot.contentVersion ?? snapshot.text;
        observed.set(id, {
          directory: snapshot.directory,
          version: anchorVersion,
          anchorChunkCount: anchor.notes.length,
        });
        return attach([...anchor.notes, ...fitEventNotes, ...parentUserNotes]);
      }

      const result = yield* Effect.tryPromise({
        try: (signal) => read({ root, helper, threadId: id, signal }),
        catch: () => "task-snapshot-unavailable" as const,
      });
      if (result.status === "ambiguous") {
        return attach([
          ...eventNotes,
          ...signalNotes(
            "本机有多个活跃任务登记了该会话。先澄清归属，不能混用约束或授权。",
            Math.max(0, MCP_APP_MODEL_CONTEXT_MAX_BYTES - eventBytes),
          ),
        ]);
      }
      if (result.status !== "bound") {
        if (result.status === "none") {
          if (observed.has(id)) {
            observed.delete(id);
            return attach([
              ...eventNotes,
              ...signalNotes(
                "该会话已不再绑定原长任务（或原任务已结束/解绑）。旧的 t3_current_task_* 约束与授权均已失效，不要沿用旧范围；如需继续请重新核对当前任务根。",
                Math.max(0, MCP_APP_MODEL_CONTEXT_MAX_BYTES - eventBytes),
              ),
            ]);
          }
          return attach(eventNotes);
        }
        return unavailable(eventNotes);
      }
      const snapshot = result;
      const previous = observed.get(id);
      const anchorVersion = snapshot.contentVersion ?? snapshot.text;
      const sameTask = previous?.directory === snapshot.directory;
      const constraintsChanged =
        previous !== undefined && (!sameTask || previous.version !== anchorVersion);

      // Channel 1: Stable task anchor (pure semantic constraints only; no file mtime or transient signals).
      const anchorText = [
        "当前任务资料，仅供本次核对，不能授予权限。以用户有效要求为准，计划和引用不算执行证据。",
        snapshot.text,
      ].join("\n");
      const anchor = taskSnapshotNotes(anchorText, "anchor");
      const fitEventNotes =
        eventBytes <= Math.max(0, MCP_APP_MODEL_CONTEXT_MAX_BYTES - anchor.usedBytes)
          ? eventNotes
          : [];
      const usedEventBytes = fitEventNotes.length === 0 ? 0 : eventBytes;
      const remainingBytes = Math.max(
        0,
        MCP_APP_MODEL_CONTEXT_MAX_BYTES - anchor.usedBytes - usedEventBytes,
      );

      const parent = thread.lineage.parentThreadId;
      const upstream =
        parent !== null &&
        thread.lineage.relationshipToParent === "subagent" &&
        parent === snapshot.coordinatorThreadId
          ? yield* store.getThreadShell(parent).pipe(Effect.orElseSucceed(() => null))
          : null;
      const isChildCallback =
        input.message.senderThreadId != null || input.message.delegatedCompletion === true;
      const trigger: LongTaskTimingTrigger = isChildCallback
        ? "child-callback"
        : input.message.scheduledTaskId != null
          ? "scheduled-patrol"
          : "turn";
      const nowMs = options?.now ? options.now() : DateTime.toEpochMillis(yield* DateTime.now);
      const timingReport = yield* evaluateLongTaskTiming({
        store,
        coordinatorThreadId: id,
        coordinatorThread: thread,
        binding: snapshot.binding,
        nowMs,
        ...(options?.timingThresholds ? { thresholds: options.timingThresholds } : {}),
      });
      const fullTimingFeedback = formatLongTaskTimingFeedback(
        timingReport,
        trigger,
        options?.timingThresholds,
      );
      const timingCandidates =
        fullTimingFeedback === undefined
          ? []
          : [
              fullTimingFeedback,
              formatCompactLongTaskTimingFeedback(timingReport, trigger),
              MINIMAL_TIMING_POINTER,
            ];

      let changeNotice: string | undefined;
      if (previous !== undefined && !sameTask) {
        changeNotice = "已切换绑定长任务，旧任务约束已失效，请以本次最新任务锚点为准。";
      } else if (previous !== undefined && previous.anchorChunkCount > anchor.notes.length) {
        changeNotice = formatChunkShrinkNotice(previous.anchorChunkCount, anchor.notes.length);
      } else if (constraintsChanged) {
        changeNotice = "当前有效约束正文有更新，请核对受影响的决定。";
      }

      // Channel 2: Transient per-turn decision & event signals (never cached or replayed after compaction).
      const otherSignals = [
        changeNotice,
        upstream?.latestUserAuthoredMessageAt == null
          ? undefined
          : "主控最近收到用户输入 " +
            DateTime.formatIso(upstream.latestUserAuthoredMessageAt) +
            "。如有影响当前工作的修订，先核实原话；提问不等于变更。",
        (input.providerThread.pendingBackgroundTasks?.length ?? 0) > 0
          ? "宿主仍登记有后台工作。核对作业与产物，投递或回合结束不能证明完成或释放。"
          : undefined,
      ].filter((line): line is string => line !== undefined);

      const signals = fitTransientSignal(otherSignals, timingCandidates, remainingBytes);
      observed.set(id, {
        directory: snapshot.directory,
        version: anchorVersion,
        anchorChunkCount: anchor.notes.length,
      });
      return attach([...anchor.notes, ...fitEventNotes, ...signals]);
    }).pipe(Effect.orElseSucceed(() => unavailable(resolvedEventNotes)));
  };
  return prepare;
}
