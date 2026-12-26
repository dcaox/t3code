import type { ProviderOptionDescriptor } from "@t3tools/contracts/model";
import type { ProviderOptionSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2DelegatedTaskRole } from "@t3tools/contracts/orchestrationV2";
import type { OrchestratorMcpThreadSendInput } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";
import * as Scope from "effect/Scope";
import { McpSchema, type McpServer } from "effect/ai";

import {
  resolveMarkedRuntimePromptSync,
  resolveRuntimePromptSlotSync,
} from "../orchestration-v2/RuntimePrompts.ts";

/** Hot-reloads the `delegate_sender` slot into `delegate_task`'s advertised description. */
export function formatDelegateTaskDescription(
  baseDescription: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const slotText = resolveRuntimePromptSlotSync("delegate_sender", env).text;
  if (slotText === undefined) return baseDescription;
  return baseDescription.length > 0 ? `${baseDescription}\n\n${slotText}` : slotText;
}

const delegateTaskRefreshers = new Set<() => Effect.Effect<void>>();

/** Refreshes every live MCP server's advertised `delegate_task` description on request admission. */
export const refreshDelegateTaskDescriptions: Effect.Effect<void> = Effect.suspend(() =>
  delegateTaskRefreshers.size === 0
    ? Effect.void
    : Effect.forEach(delegateTaskRefreshers, (refresh) => refresh(), { discard: true }),
);

/**
 * Registers an MCP tool with its compact advertised schema, and for `delegate_task` attaches a
 * scoped hot-reloader so edits to `runtime-prompts.md` (`delegate_sender`) take effect live.
 */
export const addAdvertisedMcpTool = Effect.fnUntraced(function* (input: {
  readonly server: McpServer.McpServer["Service"];
  readonly registrationScope: Scope.Scope;
  readonly options: Parameters<McpServer.McpServer["Service"]["addTool"]>[0];
  readonly inputSchema: unknown;
}) {
  const { server, registrationScope, options, inputSchema } = input;
  const title = options.tool.title ?? options.tool.annotations?.title;
  if (options.tool.name !== "delegate_task") {
    return yield* server.addTool({
      ...options,
      tool: new McpSchema.Tool({
        ...options.tool,
        ...(title === undefined ? {} : { title }),
        inputSchema,
      }),
    });
  }
  const baseDescription = options.tool.description ?? "";
  let currentDescription = formatDelegateTaskDescription(baseDescription);
  const buildDelegateTool = (description: string) =>
    new McpSchema.Tool({
      ...options.tool,
      ...(title === undefined ? {} : { title }),
      description,
      inputSchema,
    });
  yield* server.addTool({
    ...options,
    tool: buildDelegateTool(currentDescription),
  });
  const refresh = () =>
    Effect.suspend(() => {
      const nextDescription = formatDelegateTaskDescription(baseDescription);
      if (nextDescription === currentDescription) return Effect.void;
      currentDescription = nextDescription;
      return server.addTool({
        ...options,
        tool: buildDelegateTool(nextDescription),
      });
    });
  delegateTaskRefreshers.add(refresh);
  yield* Scope.addFinalizer(
    registrationScope,
    Effect.sync(() => {
      delegateTaskRefreshers.delete(refresh);
    }),
  );
});

/** Drops invalid inherited `reasoningEffort` for Codex Astra so personal default can apply. */
export function sanitizeInheritedCodexAstraOptions(input: {
  readonly driver: string;
  readonly canonicalModelSlug: string;
  readonly options: ReadonlyArray<ProviderOptionSelection> | undefined;
  readonly descriptors: ReadonlyArray<ProviderOptionDescriptor> | undefined;
}): ReadonlyArray<ProviderOptionSelection> | undefined {
  const { driver, canonicalModelSlug, options, descriptors } = input;
  if (
    driver !== "codex" ||
    canonicalModelSlug !== "gpt-6.3-astra" ||
    options === undefined ||
    descriptors === undefined
  ) {
    return options;
  }
  const reasoningDescriptor = descriptors.find(
    (descriptor) => descriptor.id === "reasoningEffort" && descriptor.type === "select",
  );
  if (reasoningDescriptor === undefined || reasoningDescriptor.type !== "select") {
    return options;
  }
  return options.filter(
    (selection) =>
      selection.id !== "reasoningEffort" ||
      reasoningDescriptor.options.some((choice) => choice.id === selection.value),
  );
}

/**
 * Personal default for Codex `gpt-6.3-astra`: explicit > valid inherited > personal default
 * (`"high"`) > provider default. Explicit clear (`options: []` / `{}`) or explicit
 * `reasoningEffort` (including `"low"`) is never overridden.
 */
export function applyPersonalCodexAstraDefault(input: {
  readonly driver: string;
  readonly canonicalModelSlug: string;
  readonly options: ReadonlyArray<ProviderOptionSelection> | undefined;
  readonly requestedOptions: ReadonlyArray<ProviderOptionSelection> | undefined;
  readonly descriptors: ReadonlyArray<ProviderOptionDescriptor> | undefined;
}): ReadonlyArray<ProviderOptionSelection> | undefined {
  const { driver, canonicalModelSlug, options, requestedOptions, descriptors } = input;
  if (
    driver !== "codex" ||
    canonicalModelSlug !== "gpt-6.3-astra" ||
    requestedOptions?.length === 0 ||
    (options ?? []).some((selection) => selection.id === "reasoningEffort")
  ) {
    return options;
  }
  const reasoningDescriptor = descriptors?.find(
    (descriptor) => descriptor.id === "reasoningEffort",
  );
  const supportsHigh =
    descriptors === undefined ||
    (reasoningDescriptor?.type === "select" &&
      reasoningDescriptor.options.some((choice) => choice.id === "high"));
  return supportsHigh ? [...(options ?? []), { id: "reasoningEffort", value: "high" }] : options;
}

/**
 * Prepends hot-reloaded `review_followup` / `writer_revision` (or an explicit `[slot:*]` override)
 * to a `t3_thread_send` message targeting a recorded remote delegated child.
 */
export function prepareRemoteFollowUpPrompt(
  request: OrchestratorMcpThreadSendInput,
  role: OrchestrationV2DelegatedTaskRole | undefined,
  env: Readonly<Record<string, string | undefined>> = process.env,
): OrchestratorMcpThreadSendInput {
  const marked = resolveMarkedRuntimePromptSync(request.message, env);
  if (marked.matched) {
    return {
      ...request,
      message: marked.disabled
        ? marked.remainder.length > 0
          ? marked.remainder
          : request.message
        : marked.prompt,
    };
  }
  const slot = role === "review" ? "review_followup" : "writer_revision";
  const slotText = resolveRuntimePromptSlotSync(slot, env).text;
  if (slotText === undefined || request.message.trimStart().startsWith(slotText)) {
    return request;
  }
  return {
    ...request,
    message: `${slotText}\n\n${request.message}`,
  };
}
