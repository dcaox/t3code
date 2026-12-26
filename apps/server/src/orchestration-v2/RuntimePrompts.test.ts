// oxlint-disable effecttsgo/node-builtin-import -- filesystem security and hot-reload unit tests
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "@effect/vitest";
import {
  BUILTIN_RUNTIME_PROMPTS,
  RUNTIME_PROMPT_SLOTS,
  clearRuntimePromptsCacheForTests,
  loadRuntimePrompts,
  loadRuntimePromptsSync,
  parseRuntimePromptsMarkdown,
  resolveRuntimePromptSlot,
  resolveRuntimePromptSlotSync,
  resolveScheduledTaskPrompt,
} from "./RuntimePrompts.ts";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-runtime-prompts-"));
  tempDirs.push(dir);
  return dir;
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

describe("RuntimePrompts", () => {
  it("defines the exact 11 whitelisted slots and valid built-in defaults", () => {
    expect(RUNTIME_PROMPT_SLOTS).toEqual([
      "human_turn",
      "delegate_sender",
      "writer_init",
      "writer_revision",
      "review_init",
      "review_followup",
      "callback_milestone",
      "patrol",
      "cold_audit_launcher",
      "cold_audit_observer",
      "task_resume",
    ]);
    for (const slot of RUNTIME_PROMPT_SLOTS) {
      const parsed = parseRuntimePromptsMarkdown(
        `## ${slot}\n\n${BUILTIN_RUNTIME_PROMPTS[slot]}\n`,
      );
      expect(parsed).toEqual({ ok: true, slots: { [slot]: BUILTIN_RUNTIME_PROMPTS[slot] } });
    }
  });

  it("hot-reloads edits immediately on next call and supports empty slot disable", async () => {
    const dir = await makeTempDir();
    const promptsPath = NodePath.join(dir, "runtime-prompts.md");
    await NodeFSP.writeFile(
      promptsPath,
      "# Runtime Prompts\n\n## human_turn\n\n首版真人提醒。\n\n## patrol\n\n首版巡航。\n",
      { mode: 0o644 },
    );

    const env = { T3CODE_RUNTIME_PROMPTS_PATH: promptsPath };
    const v1 = await loadRuntimePrompts(env);
    expect(v1.source).toBe("file");
    expect(v1.warning).toBeUndefined();
    expect(v1.slots.human_turn).toBe("首版真人提醒。");
    expect(v1.slots.patrol).toBe("首版巡航。");
    // Unmentioned whitelisted slots keep built-in defaults.
    expect(v1.slots.task_resume).toBe(BUILTIN_RUNTIME_PROMPTS.task_resume);

    // Edit in place: next call picks up v2 immediately without restart, and empty human_turn disables it.
    await NodeFSP.writeFile(
      promptsPath,
      "# Runtime Prompts\n\n## human_turn\n\n## patrol\n\n二版巡航正文。\n",
      { mode: 0o644 },
    );
    const v2 = await loadRuntimePrompts(env);
    expect(v2.source).toBe("file");
    expect(v2.slots.human_turn).toBe("");
    expect(v2.slots.patrol).toBe("二版巡航正文。");

    const disabledHuman = await resolveRuntimePromptSlot("human_turn", env);
    expect(disabledHuman.text).toBeUndefined();
    expect(disabledHuman.source).toBe("file");

    const syncV2 = loadRuntimePromptsSync(env);
    expect(syncV2.source).toBe("file");
    expect(syncV2.slots.patrol).toBe("二版巡航正文。");
  });

  it("falls back atomically to built-in defaults with clear warnings on invalid configs and unsafe files", async () => {
    const dir = await makeTempDir();
    const promptsPath = NodePath.join(dir, "runtime-prompts.md");
    const env = { T3CODE_RUNTIME_PROMPTS_PATH: promptsPath };

    // Unknown headings are skipped cleanly without forcing whole-file fallback.
    await NodeFSP.writeFile(
      promptsPath,
      "## bogus_slot\nhello\n\n## patrol\n保留巡航。\n",
      { mode: 0o644 },
    );
    const ignoredUnknown = await loadRuntimePrompts(env);
    expect(ignoredUnknown.source).toBe("file");
    expect(ignoredUnknown.slots.patrol).toBe("保留巡航。");

    const invalidBodies = [
      {
        label: "duplicate slot",
        body: "## human_turn\na\n## human_turn\nb\n",
        match: "duplicate slot heading",
      },
      {
        label: "mustache template",
        body: "## human_turn\nhello {{user}}\n",
        match: "template expression forbidden",
      },
      {
        label: "shell expansion",
        body: "## patrol\nrun $(whoami)\n",
        match: "template expression forbidden",
      },
      {
        label: "brace placeholder",
        body: "## task_resume\ncheck {task_id}\n",
        match: "template expression forbidden",
      },
      {
        label: "XML escaped overflow > 4000B",
        body: `## human_turn\n${"&".repeat(801)}\n`, // 801 * 5 = 4005B escaped
        match: "exceeds 4000B",
      },
      {
        label: "no headings",
        body: "# Runtime Prompts\njust prose\n",
        match: "no whitelisted",
      },
    ];

    for (const tc of invalidBodies) {
      await NodeFSP.writeFile(promptsPath, tc.body, { mode: 0o644 });
      const res = await loadRuntimePrompts(env);
      expect(res.source, tc.label).toBe("fallback");
      expect(res.slots, tc.label).toEqual(BUILTIN_RUNTIME_PROMPTS);
      expect(res.warning, tc.label).toContain(tc.match);
    }

    // Relative override path rejected.
    const relativeRes = await loadRuntimePrompts({
      T3CODE_RUNTIME_PROMPTS_PATH: "./relative/runtime-prompts.md",
    });
    expect(relativeRes.source).toBe("fallback");
    expect(relativeRes.warning).toContain("invalid T3CODE_RUNTIME_PROMPTS_PATH");

    // Missing explicit override falls back with warning; missing default HOME quietly uses built-in.
    const missingExplicit = await loadRuntimePrompts({
      T3CODE_RUNTIME_PROMPTS_PATH: NodePath.join(dir, "missing.md"),
    });
    expect(missingExplicit.source).toBe("fallback");
    expect(missingExplicit.warning).toContain("does not exist");

    const missingDefault = await loadRuntimePrompts({ HOME: dir });
    expect(missingDefault.source).toBe("builtin");
    expect(missingDefault.warning).toBeUndefined();
    expect(missingDefault.slots).toEqual(BUILTIN_RUNTIME_PROMPTS);
    expect(JSON.stringify(missingDefault.slots)).not.toContain("400 B");
    const missing = resolveRuntimePromptSlotSync("cold_audit_observer", {
      HOME: dir,
      T3CODE_DECISION_PILOT: "1",
    });
    expect(missing.warning).toContain("cold_audit_observer");
  });

  it("loads the cold audit response contract from the role file without a restart", async () => {
    const dir = await makeTempDir();
    const file = NodePath.join(dir, "runtime-prompts.md");
    const env = { T3CODE_RUNTIME_PROMPTS_PATH: file };
    const marker = "[slot:cold_audit_observer]\ncontext";
    for (const body of ["V1 AUDIT_OK", "V2 evidence before AUDIT_OK", ""]) {
      await NodeFSP.writeFile(file, "## cold_audit_observer\n\n" + body + "\n");
      const delivery = await resolveScheduledTaskPrompt(marker, env);
      expect(delivery).toMatchObject({
        matched: true,
        disabled: !body,
        prompt: body ? body + "\n\ncontext" : "",
      });
    }
  });

  it("resolves scheduled task slot markers live at wakeup time while keeping unmarked prompts untouched", async () => {
    const dir = await makeTempDir();
    const promptsPath = NodePath.join(dir, "runtime-prompts.md");
    const env = { T3CODE_RUNTIME_PROMPTS_PATH: promptsPath };

    // Legacy unmarked prompt stays 100% untouched.
    const legacy = await resolveScheduledTaskPrompt("每日巡航检查旧正文", env);
    expect(legacy).toEqual({
      matched: false,
      disabled: false,
      prompt: "每日巡航检查旧正文",
    });

    // Unknown slot marker stays untouched.
    const unknown = await resolveScheduledTaskPrompt("[slot:nonexistent]\nkeep me", env);
    expect(unknown).toEqual({
      matched: false,
      disabled: false,
      prompt: "[slot:nonexistent]\nkeep me",
    });

    await NodeFSP.writeFile(
      promptsPath,
      "## patrol\n\n巡航第一版。\n\n## cold_audit_launcher\n\n冷审启动第一版。\n",
      { mode: 0o644 },
    );

    const firstPatrol = await resolveScheduledTaskPrompt("[slot:patrol]\n任务目录：/work/t1", env);
    expect(firstPatrol).toMatchObject({
      matched: true,
      slot: "patrol",
      disabled: false,
      prompt: "巡航第一版。\n\n任务目录：/work/t1",
    });

    const coldAudit = await resolveScheduledTaskPrompt("#cold_audit_launcher\n任务：t1", env);
    expect(coldAudit).toMatchObject({
      matched: true,
      slot: "cold_audit_launcher",
      disabled: false,
      prompt: "冷审启动第一版。\n\n任务：t1",
    });

    // Live edit before next wakeup takes effect immediately.
    await NodeFSP.writeFile(promptsPath, "## patrol\n\n巡航热更新第二版。\n", { mode: 0o644 });
    const secondPatrol = await resolveScheduledTaskPrompt("[slot:patrol]\n任务目录：/work/t1", env);
    expect(secondPatrol).toMatchObject({
      matched: true,
      slot: "patrol",
      disabled: false,
      prompt: "巡航热更新第二版。\n\n任务目录：/work/t1",
    });

    // Empty slot disables scheduled prompt cleanly whether bare or followed by extra context.
    await NodeFSP.writeFile(promptsPath, "## patrol\n\n", { mode: 0o644 });
    const bareDisabled = await resolveScheduledTaskPrompt("[slot:patrol]", env);
    expect(bareDisabled).toMatchObject({
      matched: true,
      slot: "patrol",
      disabled: true,
      prompt: "",
    });
    const withRemainderDisabled = await resolveScheduledTaskPrompt(
      "[slot:patrol]\n任务目录：/work/t1",
      env,
    );
    expect(withRemainderDisabled).toMatchObject({
      matched: true,
      slot: "patrol",
      disabled: true,
      prompt: "",
    });
    const hashWithRemainderDisabled = await resolveScheduledTaskPrompt(
      "#patrol\n任务目录：/work/t1",
      env,
    );
    expect(hashWithRemainderDisabled).toMatchObject({
      matched: true,
      slot: "patrol",
      disabled: true,
      prompt: "",
    });
  });
});
