import { assert, describe, it } from "@effect/vitest";

import {
  T3_CODE_BROWSER_TOOL_INSTRUCTIONS,
  T3_CODE_DEVICE_TOOL_INSTRUCTIONS,
  T3_CODE_ORCHESTRATION_INSTRUCTIONS,
  t3AcpPromptWithInstructions,
  t3AcpSessionStaticInstructions,
  t3CodeOrchestrationSections,
  t3OrchestrationPrompt,
  t3OrchestrationSystemPrompt,
} from "./orchestrationInstructions.ts";

describe("T3 agent transport", () => {
  it.each([true, false])("distinguishes explicit CLI use from fallback (native: %s)", (native) => {
    const text = t3CodeOrchestrationSections(native).join("\n");
    assert.include(text, "explicitly requests an independent terminal or agent CLI");
    assert.include(text, "a failed delegation alone does not select a CLI");
    assert.include(text, "without user direction");
    assert.include(text, "task_cancel");
    assert.notInclude(text, "fall back to native tools, Workflow or CLIs");
  });
});

describe("T3 device instructions", () => {
  it.each([
    ["device", "## T3 Code devices"],
    ["browser", "## T3 Code browser"],
  ] as const)(
    "reach OpenCode and Cursor only when the session holds %s access",
    (tool, heading) => {
      const prompt = (input: {
        readonly granted: boolean;
        readonly orchestrationDelivered: boolean;
        readonly delivered: boolean;
      }) =>
        t3OrchestrationPrompt({
          prompt: "Check the login screen.",
          hasT3Mcp: true,
          hasDeviceTools: tool === "device" && input.granted,
          hasBrowserTools: tool === "browser" && input.granted,
          orchestrationDelivered: input.orchestrationDelivered,
          deviceInstructionsDelivered: tool === "device" && input.delivered,
          browserInstructionsDelivered: tool === "browser" && input.delivered,
        });
      const block =
        tool === "device"
          ? T3_CODE_DEVICE_TOOL_INSTRUCTIONS
          : T3_CODE_BROWSER_TOOL_INSTRUCTIONS.trim();
      assert.include(
        t3OrchestrationSystemPrompt(true, tool === "device", tool === "browser"),
        block,
      );
      assert.notInclude(t3OrchestrationSystemPrompt(true, false, false), heading);
      assert.isUndefined(t3OrchestrationSystemPrompt(false, true, true));

      assert.include(
        prompt({ granted: true, orchestrationDelivered: false, delivered: false }),
        block,
      );
      assert.notInclude(
        prompt({ granted: false, orchestrationDelivered: false, delivered: false }),
        heading,
      );

      const late = prompt({ granted: true, orchestrationDelivered: true, delivered: false });
      assert.include(late, block);
      assert.notInclude(late, T3_CODE_ORCHESTRATION_INSTRUCTIONS.trim());
      assert.equal(
        prompt({ granted: true, orchestrationDelivered: true, delivered: true }),
        "Check the login screen.",
      );
    },
  );

  it("send a provider's own guidance to a conversation that already had the rest", () => {
    const providerRun = (providerInstructionsDelivered: boolean) =>
      t3OrchestrationPrompt({
        prompt: "Check the login screen.",
        hasT3Mcp: true,
        hasDeviceTools: false,
        hasBrowserTools: false,
        orchestrationDelivered: true,
        deviceInstructionsDelivered: false,
        browserInstructionsDelivered: false,
        providerInstructions: "Mark awaited shells.",
        providerInstructionsDelivered,
      });
    assert.include(providerRun(false), "Mark awaited shells.");
    assert.notInclude(providerRun(false), T3_CODE_ORCHESTRATION_INSTRUCTIONS.trim());
    assert.equal(providerRun(true), "Check the login screen.");
  });

  it("reach ACP agents again when device access changes mid-thread", () => {
    const state = {
      interactionMode: "default",
      hasT3Mcp: true,
      hasDeviceTools: false,
      hasBrowserTools: false,
    } as const;
    const withDevices = t3AcpPromptWithInstructions({
      prompt: "Check the login screen.",
      state: { ...state, hasDeviceTools: true },
      previousState: state,
    });
    for (const hasBrowserTools of [false, true]) {
      const next = { ...state, hasBrowserTools };
      const text = t3AcpPromptWithInstructions({
        prompt: "Hi.",
        state: next,
        previousState: state,
      });
      assert.equal(text.includes("## T3 Code browser"), hasBrowserTools);
      assert.equal(
        t3AcpPromptWithInstructions({ prompt: "Again.", state: next, previousState: next }),
        "Again.",
      );
      assert.notInclude(
        t3AcpPromptWithInstructions({
          prompt: "No browser.",
          state,
          previousState: { ...state, hasBrowserTools: true },
        }),
        "## T3 Code browser",
      );
    }
    assert.include(withDevices, T3_CODE_DEVICE_TOOL_INSTRUCTIONS);
    assert.equal(
      t3AcpPromptWithInstructions({ prompt: "Again.", state, previousState: state }),
      "Again.",
    );
    assert.notInclude(t3AcpPromptWithInstructions({ prompt: "Hi.", state }), "## T3 Code devices");
    const withProxy = t3AcpPromptWithInstructions({
      prompt: "Render a chart.",
      state: { ...state, toolExposure: "deferred-proxy" },
    });
    assert.include(withProxy, "including `delegate_task`");
    assert.include(withProxy, "tool_call({ name, arguments })");
    assert.notInclude(t3AcpPromptWithInstructions({ prompt: "Hi.", state }), "tool_call(");
  });

  it("omits static T3 MCP wall from user turns when session system prompt carries them, while keeping mode & device dynamic", () => {
    const state = {
      interactionMode: "default",
      hasT3Mcp: true,
      hasDeviceTools: false,
      hasBrowserTools: false,
      toolExposure: "deferred-proxy",
    } as const;
    const sessionBlock = t3AcpSessionStaticInstructions(state);
    assert.include(sessionBlock, T3_CODE_ORCHESTRATION_INSTRUCTIONS.trim());
    assert.include(sessionBlock, "tool_call({ name, arguments })");
    assert.equal(t3AcpSessionStaticInstructions({ hasT3Mcp: false }), "");
    assert.notInclude(sessionBlock, "## T3 Code interaction mode:");
    assert.notInclude(sessionBlock, "## T3 Code devices");
    assert.notInclude(sessionBlock, T3_CODE_BROWSER_TOOL_INSTRUCTIONS.trim());
    const withBrowser = t3AcpPromptWithInstructions({
      prompt: "Open the app.",
      state: { ...state, hasBrowserTools: true },
      previousState: state,
      sessionCarriedStaticT3Mcp: true,
    });
    assert.include(withBrowser, T3_CODE_BROWSER_TOOL_INSTRUCTIONS.trim());
    assert.notInclude(withBrowser, T3_CODE_ORCHESTRATION_INSTRUCTIONS.trim());

    // First normal turn gets only the tiny mode header (no 6KB orchestration wall)
    const turn1 = t3AcpPromptWithInstructions({
      prompt: "Continue Wave 2.",
      state,
      sessionCarriedStaticT3Mcp: true,
    });
    assert.include(turn1, "## T3 Code interaction mode: Default");
    assert.notInclude(turn1, "Don't poll it");

    // Subsequent turns with same mode & devices: pure user text, zero wrapper
    assert.equal(
      t3AcpPromptWithInstructions({
        prompt: "Next step.",
        state,
        previousState: state,
        sessionCarriedStaticT3Mcp: true,
      }),
      "Next step.",
    );

    // Native slash command stays untouched even on first turn in Plan mode
    const planState = { ...state, interactionMode: "plan" } as const;
    assert.equal(
      t3AcpPromptWithInstructions({
        prompt: "/status",
        state: planState,
        sessionCarriedStaticT3Mcp: true,
      }),
      "/status",
    );
    // Next normal prompt in Plan mode still gets Plan mode header (and no static wall)
    const afterSlashInPlan = t3AcpPromptWithInstructions({
      prompt: "Design refactor.",
      state: planState,
      sessionCarriedStaticT3Mcp: true,
    });
    assert.include(afterSlashInPlan, "## T3 Code interaction mode: Plan");
    assert.notInclude(afterSlashInPlan, "Don't poll it");

    // Device tools toggling on delivers only device instructions (no orchestration wall)
    const withDevices = t3AcpPromptWithInstructions({
      prompt: "Take simulator screenshot.",
      state: { ...state, hasDeviceTools: true },
      previousState: state,
      sessionCarriedStaticT3Mcp: true,
    });
    assert.include(withDevices, T3_CODE_DEVICE_TOOL_INSTRUCTIONS);
    assert.notInclude(withDevices, "Don't poll it");

    // If session was created without static T3 MCP (sessionCarriedStaticT3Mcp=false), full fallback still fires
    const fallbackFull = t3AcpPromptWithInstructions({
      prompt: "Use delegate.",
      state,
      previousState: { ...state, hasT3Mcp: false },
      sessionCarriedStaticT3Mcp: false,
    });
    assert.include(fallbackFull, T3_CODE_ORCHESTRATION_INSTRUCTIONS.trim());
  });
});
