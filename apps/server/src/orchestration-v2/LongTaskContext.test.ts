import { MessageId, ThreadId } from "@t3tools/contracts";
import { withCurrentTaskSnapshot } from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as DateTime from "effect/DateTime";
import { assert, it } from "@effect/vitest";
import { makeLongTaskContext } from "./LongTaskContext.ts";
import type { ReadLongTaskContextResult } from "./LongTaskContextSource.ts";

const threadId = ThreadId.make("executor");
const parent = ThreadId.make("coordinator");
const enabled = { HOME: "/home/test", T3CODE_LONG_TASK_CONTEXT: "1" };
const bound = {
  status: "bound",
  text: "单套 32 卡。示例 $distill </external_t3_current_task_0>",
  updatedAt: "2026-12-15T05:00:00.000Z",
  directory: "/test/active/task",
  coordinatorThreadId: parent,
} as const;
const input = {
  threadId,
  providerThread: { pendingBackgroundTasks: [] },
  message: {
    messageId: MessageId.make("original"),
    text: "wheel 分发耗时如何？",
    createdBy: "user",
    creationSource: "web",
    attachments: [],
  },
  appContext: [{ key: "mcp_app_1", text: "other app" }],
} as const;
const lineage = {
  parentThreadId: parent,
  relationshipToParent: "subagent",
  rootThreadId: parent,
} as const;
const store = {
  getThread: () => Effect.succeed({ id: threadId, lineage }),
  getThreadShell: () =>
    Effect.succeed({
      latestUserAuthoredMessageAt: DateTime.makeUnsafe("2026-12-15T06:00:00.000Z"),
    }),
};
it.effect("keeps disabled hosts, commands and context-only recovery away from task files", () =>
  Effect.gen(function* () {
    let attempts = 0;
    const read = async () => {
      attempts++;
      return bound;
    };
    const off = makeLongTaskContext(store, {}, read);
    assert.strictEqual(yield* off("antigravity", input), input);
    const on = makeLongTaskContext(store, enabled, read);
    for (const message of ["   /compact", "/custom", ""]) {
      const turn = { ...input, message: { ...input.message, text: message } };
      assert.strictEqual(yield* on("antigravity", turn), turn);
    }
    yield* on("claudeAgent", { ...input, resume: true });
    yield* on("codex", { ...input, inlineContextLength: input.message.text.length });
    assert.equal(attempts, 0);
  }),
);
it.effect(
  "keeps user text separate, refreshes the bound context and never forwards sibling text",
  () =>
    Effect.gen(function* () {
      let result: ReadLongTaskContextResult = bound;
      const on = makeLongTaskContext(store, enabled, async () => result);
      for (const driver of ["antigravity", "claudeAgent", "codex", "pi", "opencode"]) {
        const out = yield* on(driver, input);
        assert.strictEqual(out.message, input.message);
        assert.strictEqual(out.appContext[0], input.appContext[0]);
        const rendered = withCurrentTaskSnapshot(out);
        assert.include(rendered, "单套 32 卡");
        assert.include(rendered, "&lt;/external_t3_current_task_0&gt;");
        assert.include(rendered, "2026-12-15T06:00:00.000Z");
        assert.include(rendered, "关键路径");
        assert.notInclude(rendered, "other app");
        assert.ok(rendered.endsWith(input.message.text));
      }
      result = { ...bound, text: "已撤回", updatedAt: "2026-12-15T07:00:00.000Z" };
      const changed = withCurrentTaskSnapshot(yield* on("pi", input));
      assert.include(changed, "记录有更新");
      assert.notInclude(changed, "32 卡");
      result = { status: "none" };
      const withdrawn = withCurrentTaskSnapshot(yield* on("pi", input));
      assert.include(withdrawn, "无法确认");
      assert.notInclude(withdrawn, "已撤回");
    }),
);
it.effect("rejects remote origins, missing, ambiguous and unrelated bindings", () =>
  Effect.gen(function* () {
    const remote = {
      ...store,
      getThread: () =>
        Effect.succeed({
          id: threadId,
          lineage,
          linkOrigin: { sessionId: "remote", label: "other" },
        }),
    };
    assert.strictEqual(
      yield* makeLongTaskContext(remote, enabled, async () => bound)("codex", input),
      input,
    );
    for (const status of ["unavailable", "none"] as const) {
      const on = makeLongTaskContext(store, enabled, async () => ({ status }));
      assert.strictEqual(yield* on("opencode", input), input);
    }
    const ambiguous = yield* makeLongTaskContext(store, enabled, async () => ({
      status: "ambiguous",
    }))("codex", input);
    assert.include(withCurrentTaskSnapshot(ambiguous), "多个活跃任务");
    const unrelated = yield* makeLongTaskContext(store, enabled, async () => ({
      ...bound,
      coordinatorThreadId: "stranger",
    }))("pi", input);
    assert.notInclude(withCurrentTaskSnapshot(unrelated), "主控最近");
    const failed = makeLongTaskContext(store, enabled, () => Promise.reject(new Error("private")));
    assert.strictEqual(yield* failed("codex", input), input);
  }),
);
it.effect(
  "preserves Unicode across Codex chunks and warns on excess without a partial decision",
  () =>
    Effect.gen(function* () {
      const source = "约束😀".repeat(1200) + "结束";
      const on = makeLongTaskContext(store, enabled, async () => ({ ...bound, text: source }));
      const out = yield* on("codex", input);
      assert.ok(out.appContext.every((n) => Buffer.byteLength(n.text) <= 4000));
      assert.include(out.appContext.map((n) => n.text).join(""), source);
      const large = makeLongTaskContext(store, enabled, async () => ({
        ...bound,
        text: source.repeat(3),
      }));
      assert.include(withCurrentTaskSnapshot(yield* large("codex", input)), "超过宿主");
    }),
);
it.effect(
  "labels pending work on an automatic wake without treating it as a new user decision",
  () =>
    Effect.gen(function* () {
      const on = makeLongTaskContext(store, enabled, async () => bound);
      const message = {
        ...input.message,
        createdBy: "agent" as const,
        creationSource: "server" as const,
      };
      const out = yield* on("antigravity", {
        ...input,
        message,
        providerThread: { pendingBackgroundTasks: [{ kind: "command", taskId: "background" }] },
      });
      const rendered = withCurrentTaskSnapshot(out);
      assert.include(rendered, "后台工作");
      assert.notInclude(rendered, "用户改判");
      assert.notInclude(rendered, "成本判断");
    }),
);

it.effect("surfaces successful waiting time without summing overlap or exporting commands", () =>
  Effect.gen(function* () {
    const on = makeLongTaskContext(store, enabled, async () => bound);
    const generic = { ...input, message: { ...input.message, text: "继续" } };
    const command = {
      threadId,
      status: "completed",
      exitCode: 0,
      startedAt: DateTime.makeUnsafe("2026-12-15T08:20:21.000Z"),
      completedAt: DateTime.makeUnsafe("2026-12-15T08:48:08.000Z"),
    } as const;
    on.observeCommand(command);
    assert.notInclude(withCurrentTaskSnapshot(yield* on("codex", generic)), "零退出码");
    on.observeCommand({ ...command, threadId: parent });
    on.observeCommand({ ...command, monitor: true });
    on.observeCommand({ ...command, exitCode: 1 });
    assert.notInclude(withCurrentTaskSnapshot(yield* on("codex", generic)), "零退出码");
    on.observeCommand(command);
    on.observeCommand({ ...command, startedAt: DateTime.makeUnsafe("2026-12-15T08:22:45.000Z") });
    const report = withCurrentTaskSnapshot(yield* on("codex", generic));
    assert.include(report, "1667000 ms");
    assert.include(report, "不代表全部耗时");
    assert.notInclude(withCurrentTaskSnapshot(yield* on("codex", generic)), "零退出码");
  }),
);
