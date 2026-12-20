// oxlint-disable effecttsgo/node-builtin-import -- temp file fixture for hot-reload taskPrompt tests
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "@effect/vitest";
import {
  BUILTIN_RUNTIME_PROMPTS,
  clearRuntimePromptsCacheForTests,
} from "../orchestration-v2/RuntimePrompts.ts";
import { taskPrompt } from "./delegatedTaskModes.ts";

describe("taskPrompt runtime-prompts slot wiring", () => {
  afterEach(() => {
    clearRuntimePromptsCacheForTests();
  });

  it("prepends writer_init for non-review/non-research roles, skips writer_init for research, and prepends review_init for review", () => {
    const env = { HOME: "/home/nonexistent-test-home" };
    for (const role of [undefined, "general", "implementation", "design", "test"] as const) {
      const rendered = taskPrompt(
        {
          task: "Implement feature X.",
          ...(role === undefined ? {} : { role }),
        },
        env,
      );
      expect(rendered).toBe(`${BUILTIN_RUNTIME_PROMPTS.writer_init}\n\nImplement feature X.`);
      expect(rendered).not.toContain("Act as the ");
    }

    const researchRendered = taskPrompt({ task: "Scout branches.", role: "research" }, env);
    expect(researchRendered).toBe("Scout branches.");

    const reviewRendered = taskPrompt({ task: "Audit the diff.", role: "review" }, env);
    expect(reviewRendered).toBe(`${BUILTIN_RUNTIME_PROMPTS.review_init}\n\nAudit the diff.`);
    expect(reviewRendered).not.toContain("Act as the ");
  });

  it("hot-reloads writer_init, review_init, and cold_audit_observer, supports [slot:<name>] override, avoids double-stacking, and skips empty slots", async () => {
    const tmp = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-task-prompt-slots-"));
    const promptsPath = NodePath.join(tmp, "runtime-prompts.md");
    try {
      await NodeFSP.writeFile(
        promptsPath,
        [
          "## writer_init",
          "",
          "热更新写者首轮 V1。",
          "",
          "## review_init",
          "",
          "热更新审阅首轮 V1。",
          "",
          "## cold_audit_observer",
          "",
          "热更新冷审观察者 V1。",
          "",
        ].join("\n"),
        { mode: 0o644 },
      );
      const env = { T3CODE_RUNTIME_PROMPTS_PATH: promptsPath };

      // 1. Default role slots hot-loaded from file.
      expect(taskPrompt({ task: "Do work.", role: "implementation" }, env)).toBe(
        "热更新写者首轮 V1。\n\nDo work.",
      );
      expect(taskPrompt({ task: "Check PR.", role: "review" }, env)).toBe(
        "热更新审阅首轮 V1。\n\nCheck PR.",
      );

      // 2. Explicit [slot:cold_audit_observer] overrides default review_init without double-stacking.
      expect(
        taskPrompt({ task: "[slot:cold_audit_observer]\n核查全任务现场。", role: "review" }, env),
      ).toBe("热更新冷审观察者 V1。\n\n核查全任务现场。");

      // 3. Explicit cold_audit_observer body already pasted at task start does NOT stack review_init.
      const verbatimColdAudit = "热更新冷审观察者 V1。\n\n请核查主控与子代理进展。";
      expect(taskPrompt({ task: verbatimColdAudit, role: "review" }, env)).toBe(verbatimColdAudit);

      // 4. Hot-edit on disk immediately updates without restart; empty slot disables preamble.
      await NodeFSP.writeFile(
        promptsPath,
        [
          "## writer_init",
          "",
          "",
          "## review_init",
          "",
          "热更新审阅首轮 V2。",
          "",
          "## cold_audit_observer",
          "",
          "",
        ].join("\n"),
        { mode: 0o644 },
      );

      expect(taskPrompt({ task: "Do work.", role: "implementation" }, env)).toBe("Do work.");
      expect(taskPrompt({ task: "Check PR.", role: "review" }, env)).toBe(
        "热更新审阅首轮 V2。\n\nCheck PR.",
      );
      expect(
        taskPrompt({ task: "[slot:cold_audit_observer]\n仅保留正文。", role: "review" }, env),
      ).toBe("仅保留正文。");
    } finally {
      clearRuntimePromptsCacheForTests();
      await NodeFSP.rm(tmp, { recursive: true, force: true });
    }
  });
});
