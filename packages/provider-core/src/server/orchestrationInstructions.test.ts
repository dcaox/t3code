import { assert, describe, it } from "@effect/vitest";

import {
  T3_ACP_POST_CHECKPOINT_GUIDANCE,
  T3_CODE_DEVICE_TOOL_INSTRUCTIONS,
  T3_CODE_ORCHESTRATION_INSTRUCTIONS,
  t3AcpPromptWithInstructions,
  t3AcpSessionStaticInstructions,
  t3OrchestrationPrompt,
  t3OrchestrationSystemPrompt,
} from "./orchestrationInstructions.ts";

describe("T3 device instructions", () => {
  it("reach OpenCode and Cursor only when the session holds device access", () => {
    assert.include(t3OrchestrationSystemPrompt(true, true), T3_CODE_DEVICE_TOOL_INSTRUCTIONS);
    assert.notInclude(t3OrchestrationSystemPrompt(true, false), "## T3 Code devices");
    assert.isUndefined(t3OrchestrationSystemPrompt(false, true));

    const firstRun = (hasDeviceTools: boolean) =>
      t3OrchestrationPrompt({
        prompt: "Check the login screen.",
        hasT3Mcp: true,
        hasDeviceTools,
        orchestrationDelivered: false,
        deviceInstructionsDelivered: false,
      });
    assert.include(firstRun(true), T3_CODE_DEVICE_TOOL_INSTRUCTIONS);
    assert.notInclude(firstRun(false), "## T3 Code devices");

    const laterRun = (deviceInstructionsDelivered: boolean) =>
      t3OrchestrationPrompt({
        prompt: "Check the login screen.",
        hasT3Mcp: true,
        hasDeviceTools: true,
        orchestrationDelivered: true,
        deviceInstructionsDelivered,
      });
    assert.include(laterRun(false), T3_CODE_DEVICE_TOOL_INSTRUCTIONS);
    assert.notInclude(laterRun(false), T3_CODE_ORCHESTRATION_INSTRUCTIONS.trim());
    assert.equal(laterRun(true), "Check the login screen.");

    // A provider's own guidance reaches a conversation that already had the rest.
    const providerRun = (providerInstructionsDelivered: boolean) =>
      t3OrchestrationPrompt({
        prompt: "Check the login screen.",
        hasT3Mcp: true,
        hasDeviceTools: false,
        orchestrationDelivered: true,
        deviceInstructionsDelivered: false,
        providerInstructions: "Mark awaited shells.",
        providerInstructionsDelivered,
      });
    assert.include(providerRun(false), "Mark awaited shells.");
    assert.notInclude(providerRun(false), T3_CODE_ORCHESTRATION_INSTRUCTIONS.trim());
    assert.equal(providerRun(true), "Check the login screen.");
  });

  it("reach ACP agents again when device access changes mid-thread", () => {
    const state = { interactionMode: "default", hasT3Mcp: true, hasDeviceTools: false } as const;
    const withDevices = t3AcpPromptWithInstructions({
      prompt: "Check the login screen.",
      state: { ...state, hasDeviceTools: true },
      previousState: state,
    });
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
      toolExposure: "deferred-proxy",
    } as const;
    const sessionBlock = t3AcpSessionStaticInstructions(state);
    assert.include(sessionBlock, T3_CODE_ORCHESTRATION_INSTRUCTIONS.trim());
    assert.include(sessionBlock, "tool_call({ name, arguments })");
    assert.include(sessionBlock, T3_ACP_POST_CHECKPOINT_GUIDANCE);
    assert.notInclude(sessionBlock, "## T3 Code interaction mode:");
    assert.notInclude(sessionBlock, "## T3 Code devices");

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
