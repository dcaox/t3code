import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2TaskContextRequest,
} from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as ProviderRegistry from "../provider/ProviderRegistry.ts";

export const ONE_SHOT_TASK_COMMAND_RE = /^\/(t3-task|task)(?=\s|$)[^\S\n]*([\s\S]*)$/i;
export const ONE_SHOT_TASK_INSPECT_PROMPT =
  "仅只读说明当前绑定长任务的目标、剩余差距与已验证入口，不要启动或修改任何业务工作。";

export function parseOneShotTaskCommand(
  text: string,
  attachments: ReadonlyArray<unknown>,
  providerHasNativeTask: boolean,
): {
  readonly text: string;
  readonly taskContextRequest: OrchestrationV2TaskContextRequest;
} | null {
  const match = ONE_SHOT_TASK_COMMAND_RE.exec(text.trimStart());
  if (match === null) return null;
  const keyword = (match[1] ?? "").toLowerCase();
  if (keyword === "task" && providerHasNativeTask) return null;
  const remainder = (match[2] ?? "").trim();
  const action: OrchestrationV2TaskContextRequest["action"] =
    remainder.length === 0 && attachments.length === 0 ? "inspect" : "prompt";
  return {
    text: action === "inspect" ? ONE_SHOT_TASK_INSPECT_PROMPT : remainder,
    taskContextRequest: { mode: "once", action },
  };
}

interface ProjectWorkspaceLookup {
  readonly get: (
    projectId: ProjectId,
  ) => Effect.Effect<Option.Option<{ readonly workspaceRoot: string }>, object>;
}

/** Checks whether the target provider instance advertises a native `/task` slash command. */
export const providerDeclaresNativeTaskCommand = Effect.fn(
  "OneShotTaskCommand.providerDeclaresNativeTaskCommand",
)(function* (input: {
  readonly providerRegistry: Option.Option<ProviderRegistry.ProviderRegistry["Service"]>;
  readonly projects: ProjectWorkspaceLookup;
  readonly keyword?: string;
  readonly providerInstanceId: ProviderInstanceId;
  readonly thread: Pick<OrchestrationV2AppThread, "projectId" | "worktreePath">;
}) {
  if (Option.isNone(input.providerRegistry)) return false;
  const providers = yield* input.providerRegistry.value.getProviders.pipe(
    Effect.orElseSucceed(() => []),
  );
  const provider = providers.find((candidate) => candidate.instanceId === input.providerInstanceId);
  if (provider === undefined) return false;
  const hasTask = (commands: ReadonlyArray<{ readonly name: string }> | undefined) =>
    commands?.some(
      (command) =>
        command.name.trim().replace(/^\/+/, "").toLowerCase() === (input.keyword ?? "task"),
    ) === true;
  if (hasTask(provider.slashCommands)) return true;
  const cwd =
    input.thread.worktreePath ??
    (yield* input.projects.get(input.thread.projectId).pipe(
      Effect.map((project) => (Option.isSome(project) ? project.value.workspaceRoot : null)),
      Effect.orElseSucceed(() => null),
    ));
  if (cwd !== null) {
    const snapshot = provider.workspaceSnapshots?.find((entry) => entry.cwd === cwd);
    if (hasTask(snapshot?.slashCommands)) return true;
  }
  return false;
});

/**
 * Intercepts a standalone leading `/task` (or `/t3-task` when provider advertises native `/task`)
 * for a direct human message when `T3CODE_LONG_TASK_CONTEXT=1`, returning the stripped prompt text
 * and trusted `taskContextRequest` metadata (or `null` when untouched).
 */
export const resolveDirectHumanOneShotTaskCommand = Effect.fn(
  "OneShotTaskCommand.resolveDirectHumanOneShotTaskCommand",
)(function* (input: {
  readonly isDirectHuman: boolean;
  readonly text: string;
  readonly attachments: ReadonlyArray<unknown>;
  readonly providerInstanceId: ProviderInstanceId;
  readonly thread: Pick<OrchestrationV2AppThread, "projectId" | "worktreePath">;
  readonly providerRegistry: Option.Option<ProviderRegistry.ProviderRegistry["Service"]>;
  readonly projects: ProjectWorkspaceLookup;
  readonly env?: Readonly<Record<string, string | undefined>>;
}) {
  const env = input.env ?? process.env;
  if (
    input.isDirectHuman &&
    env.T3CODE_LONG_TASK_CONTEXT === "1" &&
    env.T3CODE_DECISION_PILOT === "1" &&
    /^\/check(?:\s|$)/i.test(input.text.trimStart())
  ) {
    // Keep an existing provider-native command. This request is deliberately
    // an ordinary human turn; unlike /task it does not load the state anchor.
    if (yield* providerDeclaresNativeTaskCommand({ ...input, keyword: "check" })) return null;
    return {
      taskContextRequest: undefined,
      text:
        "只读独立复核用户原始目标、当前动作和一手证据。先判断最值得做的下一步，再比较当前路线，指出最能推翻判断的事实。不要启动、修改或停止业务。\n" +
        input.text.trimStart().slice(6).trim(),
    };
  }
  if (
    !input.isDirectHuman ||
    env.T3CODE_LONG_TASK_CONTEXT?.trim() !== "1" ||
    !ONE_SHOT_TASK_COMMAND_RE.test(input.text.trimStart())
  ) {
    return null;
  }
  const leadingKeyword =
    ONE_SHOT_TASK_COMMAND_RE.exec(input.text.trimStart())?.[1]?.toLowerCase() ?? "";
  const providerHasNativeTask =
    leadingKeyword === "task"
      ? yield* providerDeclaresNativeTaskCommand({
          providerRegistry: input.providerRegistry,
          projects: input.projects,
          providerInstanceId: input.providerInstanceId,
          thread: input.thread,
        })
      : false;
  return parseOneShotTaskCommand(input.text, input.attachments, providerHasNativeTask);
});
