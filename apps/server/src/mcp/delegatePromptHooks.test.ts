// oxlint-disable effecttsgo/node-builtin-import -- temp file fixtures for delegate prompt hook tests
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProviderOptionDescriptor } from "@t3tools/contracts/model";
import { assert, describe, it } from "@effect/vitest";

import { clearRuntimePromptsCacheForTests } from "../orchestration-v2/RuntimePrompts.ts";
import {
  applyPersonalCodexAstraDefault,
  formatDelegateTaskDescription,
  prepareRemoteFollowUpPrompt,
  sanitizeInheritedCodexAstraOptions,
} from "./delegatePromptHooks.ts";

const ASTRA_DESCRIPTORS: ReadonlyArray<ProviderOptionDescriptor> = [
  {
    id: "reasoningEffort",
    label: "Reasoning effort",
    type: "select",
    options: [
      { id: "low", label: "Low" },
      { id: "medium", label: "Medium" },
      { id: "high", label: "High" },
      { id: "xhigh", label: "Extra High" },
    ],
  },
];

describe("delegatePromptHooks", () => {
  it("hot-reloads delegate_sender into delegate_task description and respects empty disable", async () => {
    const tmp = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-delegate-hooks-"));
    const promptsPath = NodePath.join(tmp, "runtime-prompts.md");
    try {
      clearRuntimePromptsCacheForTests();
      await NodeFSP.writeFile(promptsPath, "## delegate_sender\n\n派工提示 V1。\n", {
        mode: 0o644,
      });
      assert.strictEqual(
        formatDelegateTaskDescription("Base.", { T3CODE_RUNTIME_PROMPTS_PATH: promptsPath }),
        "Base.\n\n派工提示 V1。",
      );
      await NodeFSP.writeFile(promptsPath, "## delegate_sender\n\n\n", { mode: 0o644 });
      assert.strictEqual(
        formatDelegateTaskDescription("Base.", { T3CODE_RUNTIME_PROMPTS_PATH: promptsPath }),
        "Base.",
      );
    } finally {
      clearRuntimePromptsCacheForTests();
      await NodeFSP.rm(tmp, { recursive: true, force: true });
    }
  });

  it("applies Codex gpt-6.3-astra high default without overriding explicit or valid inherited options", () => {
    const applied = applyPersonalCodexAstraDefault({
      driver: "codex",
      canonicalModelSlug: "gpt-6.3-astra",
      options: undefined,
      requestedOptions: undefined,
      descriptors: ASTRA_DESCRIPTORS,
    });
    assert.deepEqual(applied, [{ id: "reasoningEffort", value: "high" }]);

    const explicitLow = applyPersonalCodexAstraDefault({
      driver: "codex",
      canonicalModelSlug: "gpt-6.3-astra",
      options: [{ id: "reasoningEffort", value: "low" }],
      requestedOptions: [{ id: "reasoningEffort", value: "low" }],
      descriptors: ASTRA_DESCRIPTORS,
    });
    assert.deepEqual(explicitLow, [{ id: "reasoningEffort", value: "low" }]);

    const explicitClear = applyPersonalCodexAstraDefault({
      driver: "codex",
      canonicalModelSlug: "gpt-6.3-astra",
      options: [],
      requestedOptions: [],
      descriptors: ASTRA_DESCRIPTORS,
    });
    assert.deepEqual(explicitClear, []);

    const sanitized = sanitizeInheritedCodexAstraOptions({
      driver: "codex",
      canonicalModelSlug: "gpt-6.3-astra",
      options: [{ id: "reasoningEffort", value: "bogus" }],
      descriptors: ASTRA_DESCRIPTORS,
    });
    assert.deepEqual(sanitized, []);
  });

  it("keeps ordinary questions unmodified without a valid prompt file", async () => {
    const tmp = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-plain-message-"));
    const file = NodePath.join(tmp, "runtime-prompts.md");
    const env = { T3CODE_RUNTIME_PROMPTS_PATH: file, T3CODE_DECISION_PILOT: "1" };
    const query = { threadId: ThreadId.make("thread:pair"), message: "Q17 目前进展如何？" };
    try {
      for (const text of [
        null,
        "## unknown_slot\nexample",
        "## writer_revision\n\n## review_followup\n",
      ]) {
        if (text !== null) await NodeFSP.writeFile(file, text);
        for (const role of ["implementation", "review"] as const) {
          assert.equal(prepareRemoteFollowUpPrompt(query, role, env).message, query.message);
        }
      }
    } finally {
      clearRuntimePromptsCacheForTests();
      await NodeFSP.rm(tmp, { recursive: true, force: true });
    }
  });

  it("prepends review_followup / writer_revision on remote follow-ups and respects [slot:*]", async () => {
    const tmp = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-remote-followup-"));
    const promptsPath = NodePath.join(tmp, "runtime-prompts.md");
    const env = { T3CODE_RUNTIME_PROMPTS_PATH: promptsPath };
    try {
      clearRuntimePromptsCacheForTests();
      await NodeFSP.writeFile(
        promptsPath,
        "## review_followup\n\n复审提示。\n\n## writer_revision\n\n修订提示。\n",
        { mode: 0o644 },
      );
      const base = { threadId: ThreadId.make("thread:remote-1"), message: "请核查补丁。" };
      assert.strictEqual(
        prepareRemoteFollowUpPrompt(base, "review", env).message,
        "复审提示。\n\n请核查补丁。",
      );
      assert.strictEqual(
        prepareRemoteFollowUpPrompt(base, "implementation", env).message,
        "修订提示。\n\n请核查补丁。",
      );
      assert.strictEqual(
        prepareRemoteFollowUpPrompt(
          { ...base, message: "[slot:review_followup]\n已更新。" },
          "implementation",
          env,
        ).message,
        "复审提示。\n\n已更新。",
      );
    } finally {
      clearRuntimePromptsCacheForTests();
      await NodeFSP.rm(tmp, { recursive: true, force: true });
    }
  });
});
