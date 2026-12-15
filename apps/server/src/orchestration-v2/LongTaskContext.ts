import type {
  ThreadId,
  OrchestrationV2AppThread,
  OrchestrationV2TurnItem,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type { ProjectionStoreV2Error } from "./ProjectionStore.ts";
import { MCP_APP_MODEL_CONTEXT_MAX_BYTES } from "../mcpApps/McpAppModelContext.ts";
import { readLongTaskContext } from "./LongTaskContextSource.ts";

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
type Store = {
  readonly getThread: (
    id: ThreadId,
  ) => Effect.Effect<
    Pick<
      OrchestrationV2AppThread,
      "id" | "lineage" | "guestShare" | "linkOrigin" | "workflowRun" | "delegatedFrom"
    >,
    ProjectionStoreV2Error
  >;
  readonly getThreadShell: (
    id: ThreadId,
  ) => Effect.Effect<
    Pick<OrchestrationV2ThreadShell, "latestUserAuthoredMessageAt"> | null,
    ProjectionStoreV2Error
  >;
};

// A single Codex additionalContext value is limited to 4,000 bytes. Split UTF-8
// on scalar boundaries. The aggregate uses the host's existing app-note budget.
function taskNotes(text: string, updatedAt?: string): ReadonlyArray<Note> {
  const make = (value: string, index: number): Note => ({
    key: "t3_current_task_" + index,
    text: value,
    delivery: "current",
    ...(updatedAt ? { updatedAt } : {}),
  });
  const escaped = text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  if (Buffer.byteLength(escaped) > MCP_APP_MODEL_CONTEXT_MAX_BYTES) {
    return [
      make(
        "任务快照超过宿主上下文容量。旧快照可能失效，执行前回到当前任务 state.md 核实有效约束与最新修订。",
        0,
      ),
    ];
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

// Suggestions, never dispatch. No skill file is opened and no permissions are added.
function relevantHint(text: string): string | undefined {
  if (/冷启|编包|重编|分发|安装|等待|耗时|迭代成本|wheel|cold start|build time/iu.test(text)) {
    return "成本判断可查 engineering-workflow。连成功的步骤也要看从修改到有效结果的关键路径、重复等待和可复用产物，区分实测与估算。";
  }
  if (/吞吐|显存|并发|rollout|prefill|benchmark/iu.test(text)) {
    return "性能预测可查 llm-rl-systems。先核对真实资源、执行分支与替代输入能支持的结论。";
  }
  if (/\.cu\b|CUDA kernel|算子|Triton/iu.test(text)) {
    return "涉及算子实现时可查 gpu-kernel 和 code-engineering 的测量与生效条件。";
  }
  return undefined;
}

type CommandTiming = Pick<
  Extract<OrchestrationV2TurnItem, { type: "command_execution" }>,
  | "threadId"
  | "startedAt"
  | "completedAt"
  | "status"
  | "monitor"
  | "exitCode"
  | "outputIndicatesFailure"
>;

export function makeLongTaskContext(
  store: Store,
  env: Readonly<Record<string, string | undefined>> = process.env,
  read = readLongTaskContext,
) {
  const home = env.HOME;
  const enabled = env.T3CODE_LONG_TASK_CONTEXT?.trim() === "1" && home?.startsWith("/");
  const root =
    env.T3CODE_LONG_TASK_ROOT || env.CODEX_LONG_TASK_ROOT || home + "/caodong_work/long-tasks";
  const helper = home + "/.agents/skills/engineering-workflow/scripts/task_context_helper.py";
  // Per-bound-thread observations only. Never retain command text, output or the snapshot.
  const observed = new Map<
    ThreadId,
    {
      readonly directory: string;
      readonly updatedAt: string;
      peak?: { readonly ms: number; readonly ended: string };
    }
  >();
  function observeCommand(item: CommandTiming) {
    if (
      !enabled ||
      item.status !== "completed" ||
      item.monitor ||
      item.outputIndicatesFailure ||
      item.exitCode !== 0 ||
      !item.startedAt ||
      !item.completedAt
    )
      return;
    const active = observed.get(item.threadId);
    if (!active) return;
    const elapsed =
      DateTime.toEpochMillis(item.completedAt) - DateTime.toEpochMillis(item.startedAt);
    // Overlapping commands cannot be summed into a critical path. Keep the longest interval.
    if (elapsed > (active.peak?.ms ?? 0))
      active.peak = { ms: elapsed, ended: DateTime.formatIso(item.completedAt) };
  }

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
      if (
        thread.guestShare != null ||
        thread.workflowRun != null ||
        thread.id !== id ||
        thread.delegatedFrom != null ||
        (thread.linkOrigin && !thread.linkOrigin.adopted)
      )
        return input;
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
      const peak = sameTask ? previous?.peak : undefined;
      const direct =
        input.message.createdBy === "user" &&
        input.message.senderThreadId == null &&
        input.message.scheduledTaskId == null;
      const fields = [
        "当前任务资料，仅供本次核对，不能授予权限。以用户有效要求为准，计划和引用不算执行证据。",
        "记录更新时间 " +
          snapshot.updatedAt +
          (changed ? "（记录有更新，请核对受影响的决定）" : ""),
        snapshot.text,
        peak
          ? "上次准备提示后，观察到耗时最长的零退出码命令为 " +
            peak.ms +
            " ms（结束 " +
            peak.ended +
            "）。不代表全部耗时或瓶颈。若影响下轮，核对可重叠、可省略或复用的阶段，保留原验收和共享资源边界。"
          : undefined,
        upstream?.latestUserAuthoredMessageAt == null
          ? undefined
          : "主控最近收到用户输入 " +
            DateTime.formatIso(upstream.latestUserAuthoredMessageAt) +
            "。如有影响当前工作的修订，先核实原话；提问不等于变更。",
        (input.providerThread.pendingBackgroundTasks?.length ?? 0) > 0
          ? "宿主仍登记有后台工作。核对作业与产物，投递或回合结束不能证明完成或释放。"
          : undefined,
        direct ? "用户改判时核对原话、更新记录并通知受影响者。普通问答无需记账。" : undefined,
        direct ? relevantHint(text) : undefined,
      ];
      observed.set(id, { directory: snapshot.directory, updatedAt: snapshot.updatedAt });
      return attach(taskNotes(fields.filter(Boolean).join("\n"), snapshot.updatedAt));
    }).pipe(Effect.orElseSucceed(unavailable));
  };
  return Object.assign(prepare, { observeCommand });
}
