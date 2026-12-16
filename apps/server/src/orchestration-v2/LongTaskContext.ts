import type { ThreadId, OrchestrationV2ThreadShell } from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type { ProjectionStoreV2Error } from "./ProjectionStore.ts";
import { MCP_APP_MODEL_CONTEXT_MAX_BYTES } from "../mcpApps/McpAppModelContext.ts";
import { readLongTaskContext } from "./LongTaskContextSource.ts";
import {
  evaluateLongTaskTiming,
  formatCompactLongTaskTimingFeedback,
  formatLongTaskTimingFeedback,
  isLocallyIsolatedThread,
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
};

export interface MakeLongTaskContextOptions {
  readonly now?: () => number;
  readonly timingThresholds?: Partial<LongTaskTimingThresholds>;
}

const MINIMAL_TIMING_POINTER = "执行反馈：有待核对异常，运行 audit timing 查看。";

function escapeNoteXml(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

// A single Codex additionalContext value is limited to 4,000 bytes. Split UTF-8
// on scalar boundaries. The aggregate uses the host's existing app-note budget.
function taskNotes(
  coreText: string,
  updatedAt?: string,
  optionalFeedbackCandidates?: ReadonlyArray<string | undefined>,
): ReadonlyArray<Note> {
  const make = (value: string, index: number): Note => ({
    key: "t3_current_task_" + index,
    text: value,
    delivery: "current",
    ...(updatedAt ? { updatedAt } : {}),
  });
  const escapedCore = escapeNoteXml(coreText);
  const coreBytes = Buffer.byteLength(escapedCore);
  if (coreBytes > MCP_APP_MODEL_CONTEXT_MAX_BYTES) {
    return [
      make(
        "任务快照超过宿主上下文容量。旧快照可能失效，执行前回到当前任务 state.md 核实有效约束与最新修订。",
        0,
      ),
    ];
  }

  // Optional telemetry must NEVER push a valid core task snapshot over the host byte cap.
  let escaped = escapedCore;
  if (optionalFeedbackCandidates !== undefined) {
    const remainingBytes = MCP_APP_MODEL_CONTEXT_MAX_BYTES - coreBytes - 1;
    for (const candidate of optionalFeedbackCandidates) {
      if (candidate === undefined) continue;
      const escapedCandidate = escapeNoteXml(candidate);
      if (Buffer.byteLength(escapedCandidate) <= remainingBytes) {
        escaped = escapedCore + "\n" + escapedCandidate;
        break;
      }
    }
  }

  const notes: Note[] = [];
  let block = "";
  let size = 0;
  for (const scalar of escaped) {
    const bytes = Buffer.byteLength(scalar);
    if (size + bytes > 4000) {
      notes.push(make(block, notes.length));
      block = "";
      size = 0;
    }
    block += scalar;
    size += bytes;
  }
  if (block) notes.push(make(block, notes.length));
  return notes;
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
  // Per-bound-thread snapshot freshness only. Timing anomalies are computed live from projection state.
  const observed = new Map<
    ThreadId,
    {
      readonly directory: string;
      readonly updatedAt: string;
    }
  >();

  const prepare = <T extends Prompt>(driver: string, input: T): Effect.Effect<T> => {
    if (
      !enabled ||
      !root.startsWith("/") ||
      input.resume ||
      !["codex", "claudeAgent", "antigravity", "acpRegistry", "opencode", "pi"].includes(driver)
    ) {
      return Effect.succeed(input);
    }
    const text = input.message.text.slice(input.inlineContextLength ?? 0);
    if (text.trimStart().startsWith("/") || (!text.trim() && !input.message.attachments.length)) {
      return Effect.succeed(input);
    }
    const id = input.threadId;
    const attach = (notes: ReadonlyArray<Note>): T => ({
      ...input,
      appContext: [...(input.appContext ?? []), ...notes],
    });
    const unavailable = () =>
      observed.has(id)
        ? attach(
            taskNotes("上次的长任务约束快照已无法确认。不要沿用旧授权，回到任务根核对当前范围。"),
          )
        : input;
    return Effect.gen(function* () {
      const result = yield* Effect.tryPromise({
        try: (signal) => read({ root, helper, threadId: id, signal }),
        catch: () => "task-snapshot-unavailable" as const,
      });
      if (result.status === "ambiguous") {
        return attach(
          taskNotes("本机有多个活跃任务登记了该会话。先澄清归属，不能混用约束或授权。"),
        );
      }
      if (result.status !== "bound") {
        const fallback = unavailable();
        if (result.status === "none") observed.delete(id);
        return fallback;
      }
      const thread = yield* store.getThread(id);
      if (!isLocallyIsolatedThread(thread, id)) return input;
      const snapshot = result;
      const previous = observed.get(id);
      const parent = thread.lineage.parentThreadId;
      const upstream =
        parent !== null &&
        thread.lineage.relationshipToParent === "subagent" &&
        parent === snapshot.coordinatorThreadId
          ? yield* store.getThreadShell(parent).pipe(Effect.orElseSucceed(() => null))
          : null;
      const sameTask = previous?.directory === snapshot.directory;
      const changed =
        previous !== undefined && (!sameTask || previous.updatedAt !== snapshot.updatedAt);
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
      const optionalFeedbackCandidates =
        fullTimingFeedback === undefined
          ? undefined
          : [
              fullTimingFeedback,
              formatCompactLongTaskTimingFeedback(timingReport, trigger),
              MINIMAL_TIMING_POINTER,
            ];
      const direct =
        input.message.createdBy === "user" &&
        input.message.senderThreadId == null &&
        input.message.scheduledTaskId == null &&
        input.message.delegatedCompletion !== true;
      const coreFields = [
        "当前任务资料，仅供本次核对，不能授予权限。以用户有效要求为准，计划和引用不算执行证据。",
        "记录更新时间 " +
          snapshot.updatedAt +
          (changed ? "（记录有更新，请核对受影响的决定）" : ""),
        snapshot.text,
        upstream?.latestUserAuthoredMessageAt == null
          ? undefined
          : "主控最近收到用户输入 " +
            DateTime.formatIso(upstream.latestUserAuthoredMessageAt) +
            "。如有影响当前工作的修订，先核实原话；提问不等于变更。",
        (input.providerThread.pendingBackgroundTasks?.length ?? 0) > 0
          ? "宿主仍登记有后台工作。核对作业与产物，投递或回合结束不能证明完成或释放。"
          : undefined,
        direct
          ? "对照当前目标区分新决定、事实和探索性想法；核实会改变行动的依据，只同步已经生效的变化。"
          : undefined,
      ];
      observed.set(id, { directory: snapshot.directory, updatedAt: snapshot.updatedAt });
      return attach(
        taskNotes(
          coreFields.filter(Boolean).join("\n"),
          snapshot.updatedAt,
          optionalFeedbackCandidates,
        ),
      );
    }).pipe(Effect.orElseSucceed(unavailable));
  };
  return prepare;
}
