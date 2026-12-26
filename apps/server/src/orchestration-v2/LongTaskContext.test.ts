// oxlint-disable effecttsgo/node-builtin-import -- isolated temporary prompt file for LongTaskContext tests
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { afterEach, describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import {
  isLocallyIsolatedThread,
  isLongTaskContextRenderingDriver,
  makeLongTaskContext,
  resolveVerifiedAncestorsWithinTwoHops,
  type LongTaskThread,
} from "./LongTaskContext.ts";
import { clearRuntimePromptsCacheForTests } from "./RuntimePrompts.ts";

const tempDirs: string[] = [];

async function makePromptFile(content: string): Promise<string> {
  const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-ltc-"));
  tempDirs.push(dir);
  const file = NodePath.join(dir, "runtime-prompts.md");
  await NodeFSP.writeFile(file, content, "utf8");
  return file;
}

afterEach(async () => {
  clearRuntimePromptsCacheForTests();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await NodeFSP.rm(dir, { recursive: true, force: true });
    }
  }
});

function makeThread(overrides: Partial<LongTaskThread> & { readonly id: ThreadId }): LongTaskThread {
  return {
    guestShare: null,
    workflowRun: null,
    delegatedFrom: null,
    delegatedRole: null,
    linkOrigin: null,
    lineage: {
      rootThreadId: overrides.id,
      parentThreadId: null,
      relationshipToParent: null,
      depth: 0,
    },
    ...overrides,
  };
}

function makePrompt(
  threadId: ThreadId,
  text: string,
  overrides: Partial<{
    readonly createdBy: "user" | "agent" | "system";
    readonly creationSource: "web" | "mobile" | "mcp" | "scheduled_task" | "system";
    readonly senderThreadId: ThreadId;
    readonly scheduledTaskId: string;
    readonly runOrdinal: number;
    readonly taskContextRequest: { readonly action: "resume" | "inspect" };
    readonly pendingBackgroundTasks: ReadonlyArray<{ readonly id: string }>;
  }> = {},
) {
  return {
    threadId,
    runOrdinal: overrides.runOrdinal ?? 1,
    providerThread: {
      pendingBackgroundTasks: overrides.pendingBackgroundTasks as never,
    },
    message: {
      id: MessageId.make("msg-1"),
      role: "user" as const,
      text,
      attachments: [],
      createdAt: DateTime.makeUnsafe(1_700_000_000_000),
      createdBy: overrides.createdBy ?? "agent",
      creationSource: overrides.creationSource ?? "mcp",
      ...(overrides.senderThreadId ? { senderThreadId: overrides.senderThreadId } : {}),
      ...(overrides.scheduledTaskId ? { scheduledTaskId: overrides.scheduledTaskId as never } : {}),
      ...(overrides.taskContextRequest ? { taskContextRequest: overrides.taskContextRequest } : {}),
    },
  };
}

describe("LongTaskContext (thin runtime prompts + verified lineage pointer)", () => {
  it("recognizes rendering drivers and isolates remote/guest/workflow threads", () => {
    expect(isLongTaskContextRenderingDriver("antigravity")).toBe(true);
    expect(isLongTaskContextRenderingDriver("codex")).toBe(true);
    expect(isLongTaskContextRenderingDriver("opencode")).toBe(true);
    expect(isLongTaskContextRenderingDriver("unknown")).toBe(false);

    const local = makeThread({ id: ThreadId.make("t-local") });
    expect(isLocallyIsolatedThread(local, local.id)).toBe(true);
    expect(
      isLocallyIsolatedThread(
        makeThread({ id: ThreadId.make("t-guest"), guestShare: {} as never }),
        ThreadId.make("t-guest"),
      ),
    ).toBe(false);
    expect(
      isLocallyIsolatedThread(
        makeThread({ id: ThreadId.make("t-remote"), delegatedFrom: {} as never }),
        ThreadId.make("t-remote"),
      ),
    ).toBe(false);
  });

  it.effect("injects human_turn on direct human messages without touching subagent pointers", () =>
    Effect.gen(function* () {
      const promptPath = yield* Effect.promise(() =>
        makePromptFile("## human_turn\n核对意图与引用。\n"),
      );
      const coord = makeThread({ id: ThreadId.make("t-coord") });
      const store = {
        getThread: () => Effect.succeed(coord),
        findThread: () => Effect.succeed(coord),
      };
      const prepare = makeLongTaskContext(store, {
        HOME: "/tmp",
        T3CODE_LONG_TASK_CONTEXT: "1",
        T3CODE_RUNTIME_PROMPTS_PATH: promptPath,
      });

      const out = yield* prepare(
        "antigravity",
        makePrompt(coord.id, "看看进展", { createdBy: "user", creationSource: "web" }),
      );
      expect(out.appContext).toHaveLength(1);
      expect(out.appContext?.[0]?.key).toBe("t3_human_turn");
      expect(out.appContext?.[0]?.text).toContain("核对意图与引用");
    }),
  );

  it.effect("attaches role anchor and 1-line coordinator pointer for writer and 2-hop reviewer, while isolating blind research", () =>
    Effect.gen(function* () {
      const promptPath = yield* Effect.promise(() =>
        makePromptFile(
          "## writer_init\n写者职责。\n\n## review_init\n独审职责。\n\n## cold_audit_observer\n冷审职责。\n",
        ),
      );
      const coordId = ThreadId.make("t-coord");
      const writerId = ThreadId.make("t-writer");
      const reviewerId = ThreadId.make("t-reviewer");
      const blindId = ThreadId.make("t-blind");
      const coldId = ThreadId.make("t-cold");

      const threads = new Map<ThreadId, LongTaskThread>([
        [coordId, makeThread({ id: coordId })],
        [
          writerId,
          makeThread({
            id: writerId,
            delegatedRole: "implementation",
            lineage: { rootThreadId: coordId, parentThreadId: coordId, relationshipToParent: "subagent", depth: 1 },
          }),
        ],
        [
          reviewerId,
          makeThread({
            id: reviewerId,
            delegatedRole: "review",
            lineage: { rootThreadId: coordId, parentThreadId: writerId, relationshipToParent: "subagent", depth: 2 },
          }),
        ],
        [
          blindId,
          makeThread({
            id: blindId,
            delegatedRole: "research",
            lineage: { rootThreadId: coordId, parentThreadId: coordId, relationshipToParent: "subagent", depth: 1 },
          }),
        ],
        [
          coldId,
          makeThread({
            id: coldId,
            delegatedRole: "research",
            lineage: { rootThreadId: coordId, parentThreadId: coordId, relationshipToParent: "subagent", depth: 1 },
          }),
        ],
      ]);

      const store = {
        getThread: (id: ThreadId) => Effect.succeed(threads.get(id)!),
        findThread: (id: ThreadId) => Effect.succeed(threads.get(id) ?? null),
      };

      const ancestors = yield* resolveVerifiedAncestorsWithinTwoHops({
        store,
        thread: threads.get(reviewerId)!,
      });
      expect(ancestors.map((t) => t.id)).toEqual([coordId, writerId]);

      const prepare = makeLongTaskContext(store, {
        HOME: "/tmp",
        T3CODE_LONG_TASK_CONTEXT: "1",
        T3CODE_RUNTIME_PROMPTS_PATH: promptPath,
      });

      const writerOut = yield* prepare("antigravity", makePrompt(writerId, "开始实现"));
      expect(writerOut.appContext?.map((n) => n.key)).toEqual(["t3_role_init", "t3_task_source"]);
      expect(writerOut.appContext?.[1]?.text).toContain(coordId);
      expect(writerOut.appContext?.[1]?.text).toContain("humanOnly");
      expect(writerOut.appContext?.[1]?.text).toContain("query");

      const reviewOut = yield* prepare("codex", makePrompt(reviewerId, "请审方案"));
      expect(reviewOut.appContext?.map((n) => n.key)).toEqual(["t3_role_init", "t3_task_source"]);
      expect(reviewOut.appContext?.[0]?.text).toContain("独审职责");
      expect(reviewOut.appContext?.[1]?.text).toContain(coordId);

      // Blind research receives neither role_init nor coordinator pointer.
      const blindOut = yield* prepare("antigravity", makePrompt(blindId, "独立调研文档"));
      expect(blindOut.appContext).toBeUndefined();

      // Explicit cold_audit_observer marker gets role anchor + coordinator pointer on turn 1,
      // and skips duplicate role anchor on scheduled turns.
      const coldInit = yield* prepare(
        "antigravity",
        makePrompt(coldId, "[slot:cold_audit_observer]\n首次冷审"),
      );
      expect(coldInit.appContext?.map((n) => n.key)).toEqual(["t3_role_init", "t3_task_source"]);
      expect(coldInit.message.text).toBe("首次冷审");

      const coldSched = yield* prepare(
        "antigravity",
        makePrompt(coldId, "定时核查", { runOrdinal: 2, scheduledTaskId: "sched-1" }),
      );
      expect(coldSched.appContext?.map((n) => n.key)).toEqual(["t3_task_source"]);

      // Text-only driver (opencode) does not repeat persistent anchors on follow-up turns.
      const ocTurn1 = yield* prepare("opencode", makePrompt(writerId, "首轮任务", { runOrdinal: 1 }));
      expect(ocTurn1.message.text).toContain("<external_t3_role_init>");
      expect(ocTurn1.message.text).toContain("<external_t3_task_source>");

      const ocTurn2 = yield* prepare(
        "opencode",
        makePrompt(writerId, "普通跟进", { runOrdinal: 2, senderThreadId: coordId }),
      );
      expect(ocTurn2.message.text).toBe("普通跟进");
    }),
  );

  it.effect("handles explicit /task resume without scanning disk", () =>
    Effect.gen(function* () {
      const promptPath = yield* Effect.promise(() =>
        makePromptFile("## task_resume\n回到用户原话重选下一步。\n"),
      );
      const coord = makeThread({ id: ThreadId.make("t-coord") });
      const store = {
        getThread: () => Effect.succeed(coord),
        findThread: () => Effect.succeed(coord),
      };
      const prepare = makeLongTaskContext(store, {
        HOME: "/tmp",
        T3CODE_LONG_TASK_CONTEXT: "1",
        T3CODE_RUNTIME_PROMPTS_PATH: promptPath,
      });

      const out = yield* prepare(
        "antigravity",
        makePrompt(coord.id, "/task", {
          createdBy: "user",
          creationSource: "web",
          taskContextRequest: { action: "resume" },
        }),
      );
      expect(out.appContext?.some((n) => n.key === "t3_task_signal" && n.text.includes("回到用户原话"))).toBe(true);
    }),
  );

  it.effect("attaches live direct child + reviewer list on coordinator patrol and cold audit turns only", () =>
    Effect.gen(function* () {
      const promptPath = yield* Effect.promise(() =>
        makePromptFile("## cold_audit_observer\n冷审职责。\n## writer_init\n写者职责。\n"),
      );
      const coordId = ThreadId.make("t-coord");
      const writerId = ThreadId.make("t-writer");
      const reviewId = ThreadId.make("t-review");
      const coldId = ThreadId.make("t-cold");
      const threads = new Map<ThreadId, LongTaskThread>([
        [coordId, makeThread({ id: coordId })],
        [
          writerId,
          makeThread({
            id: writerId,
            delegatedRole: "implementation",
            lineage: { rootThreadId: coordId, parentThreadId: coordId, relationshipToParent: "subagent", depth: 1 },
          }),
        ],
        [
          reviewId,
          makeThread({
            id: reviewId,
            delegatedRole: "review",
            lineage: { rootThreadId: coordId, parentThreadId: writerId, relationshipToParent: "subagent", depth: 2 },
          }),
        ],
        [
          coldId,
          makeThread({
            id: coldId,
            delegatedRole: "research",
            lineage: { rootThreadId: coordId, parentThreadId: coordId, relationshipToParent: "subagent", depth: 1 },
          }),
        ],
      ]);
      const statuses = new Map<ThreadId, "running" | "completed">([
        [writerId, "running"],
        [reviewId, "completed"],
        [coldId, "running"],
      ]);
      const store = {
        getThread: (id: ThreadId) => Effect.succeed(threads.get(id)!),
        findThread: (id: ThreadId) => Effect.succeed(threads.get(id) ?? null),
        getThreadShell: (id: ThreadId) =>
          Effect.succeed({ status: statuses.get(id) ?? ("idle" as const) }),
        listAppOwnedChildThreadIds: (parentId: ThreadId) => {
          if (parentId === coordId) return Effect.succeed(new Set([writerId, coldId]));
          if (parentId === writerId) return Effect.succeed(new Set([reviewId]));
          return Effect.succeed(new Set<ThreadId>());
        },
      };
      const prepare = makeLongTaskContext(store, {
        HOME: "/tmp",
        T3CODE_LONG_TASK_CONTEXT: "1",
        T3CODE_RUNTIME_PROMPTS_PATH: promptPath,
      });

      const patrolOut = yield* prepare(
        "antigravity",
        makePrompt(coordId, "巡航", { scheduledTaskId: "sched-patrol" }),
      );
      const patrolSignal = patrolOut.appContext?.find((n) => n.key === "t3_task_signal")?.text ?? "";
      expect(patrolSignal).toContain(`${writerId} (implementation, running)`);
      expect(patrolSignal).toContain(`${reviewId} (review of ${writerId}, completed)`);

      const coldInit = yield* prepare(
        "antigravity",
        makePrompt(coldId, "[slot:cold_audit_observer]\n首轮冷审"),
      );
      const coldSignal = coldInit.appContext?.find((n) => n.key === "t3_task_signal")?.text ?? "";
      expect(coldSignal).toContain(`${writerId} (implementation, running)`);
      expect(coldSignal).toContain(`${reviewId} (review of ${writerId}, completed)`);
      expect(coldSignal).not.toContain(coldId);
    }),
  );
});
