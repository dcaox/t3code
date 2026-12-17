// oxlint-disable effecttsgo/node-builtin-import -- Test writes temporary Antigravity SQLite fixtures directly.
import * as NodeSqlite from "node:sqlite";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationV2DomainEvent,
} from "@t3tools/contracts";
import * as AcpAdapterV2 from "@t3tools/provider-acp/server/adapter";
import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import type * as EffectAcpSchema from "effect-acp/compat";
import type * as EffectAcpErrors from "effect-acp/errors";

import { normalizeAntigravitySessionUpdate } from "../provider/acp/AntigravityProtocol.ts";
import {
  makeAntigravityAcpAdapterFlavor,
  makeAntigravityAdapterV2,
} from "./Adapters/AntigravityAdapterV2.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";

const instanceId = ProviderInstanceId.make("antigravity");
const modelSelection = { instanceId, model: "gemini-4-neon" } as const;

const STEP_USER_INPUT = 14;
const STEP_PLANNER_RESPONSE = 15;
const STEP_ERROR_MESSAGE = 17;
const STEP_SYSTEM_MESSAGE = 101;
const STATUS_RUNNING = 2;
const STATUS_DONE = 3;
const STATUS_CANCELED = 6;
const STATUS_ERROR = 7;

const HTTP_503_ATTEMPT_1 = Buffer.from(
  "API error (attempt 1): transport error (Unavailable, HTTP 503): The service is currently unavailable. Please try again later.: UNAVAILABLE (code 503): The service is currently unavailable. Please try again later.",
);
const HTTP_503_TERMINATED = Buffer.from(
  "Agent execution terminated due to error.\u0012agent executor error: UNAVAILABLE (code 503): The service is currently unavailable. Please try again later.",
);
const EOF_RETRY_ATTEMPT_1 = Buffer.from(
  'API error (attempt 1): request failed: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse": EOF (retrying in 2s)',
);

function varint(value: number): Buffer {
  const bytes: number[] = [];
  let remaining = value;
  do {
    let byte = remaining & 0x7f;
    remaining >>>= 7;
    if (remaining > 0) byte |= 0x80;
    bytes.push(byte);
  } while (remaining > 0);
  return Buffer.from(bytes);
}

function protoField(field: number, body: Uint8Array): Buffer {
  return Buffer.concat([varint((field << 3) | 2), varint(body.length), body]);
}

function plannerPayload(text: string): Buffer {
  return protoField(20, protoField(1, Buffer.from(text)));
}

function writeSteps(
  databasePath: string,
  steps: ReadonlyArray<{
    readonly idx: number;
    readonly type: number;
    readonly status: number;
    readonly payload: Uint8Array;
    readonly format?: number;
  }>,
): void {
  const database = new NodeSqlite.DatabaseSync(databasePath);
  try {
    database.exec(
      "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER NOT NULL DEFAULT 0, status INTEGER NOT NULL DEFAULT 0, step_format INTEGER NOT NULL DEFAULT 0, step_payload BLOB)",
    );
    const stmt = database.prepare(
      "INSERT OR REPLACE INTO steps (idx, step_type, status, step_format, step_payload) VALUES (?, ?, ?, ?, ?)",
    );
    for (const step of steps) {
      stmt.run(step.idx, step.type, step.status, step.format ?? 0, step.payload);
    }
  } finally {
    database.close();
  }
}

interface FakeSessionHandle {
  readonly sessionId: string;
  readonly sendUpdate: (
    update: EffectAcpSchema.SessionUpdate,
  ) => Effect.Effect<void, EffectAcpErrors.AcpError>;
  readonly prompts: Array<ReadonlyArray<EffectAcpSchema.ContentBlock>>;
  readonly closedCount: () => number;
  readonly cancelledCount: () => number;
}

function makeFakeAcpRuntime(input: {
  readonly sessionId: string;
  readonly onPrompt: (
    handle: FakeSessionHandle,
    payload: Omit<EffectAcpSchema.PromptRequest, "sessionId">,
    promptIndex: number,
  ) => Effect.Effect<EffectAcpSchema.PromptResponse, EffectAcpErrors.AcpError>;
  readonly onCreated?: (handle: FakeSessionHandle) => void;
}): Effect.Effect<AcpSessionRuntime.AcpSessionRuntime["Service"]> {
  return Effect.gen(function* () {
    let sessionUpdateHandler:
      | Parameters<AcpSessionRuntime.AcpSessionRuntime["Service"]["handleSessionUpdate"]>[0]
      | undefined;
    const prompts: Array<ReadonlyArray<EffectAcpSchema.ContentBlock>> = [];
    let closed = 0;
    let cancelled = 0;
    const eventsQueue = yield* Queue.unbounded<AcpSessionRuntime.AcpSessionRuntimeEvent>();
    const modelConfigOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption> = [
      {
        id: "model",
        name: "Model",
        type: "select",
        currentValue: modelSelection.model,
        options: [{ value: modelSelection.model, name: modelSelection.model }],
      },
    ];
    const startResult: AcpSessionRuntime.AcpSessionRuntimeStartResult = {
      sessionId: input.sessionId,
      initializeResult: {
        protocolVersion: 1,
        agentInfo: { name: "antigravity-acp", version: "1.5.29" },
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: { resume: {}, close: {} },
        },
      },
      sessionSetupResult: {
        sessionId: input.sessionId,
        configOptions: modelConfigOptions,
        models: {
          currentModelId: modelSelection.model,
          availableModels: [{ modelId: modelSelection.model, name: modelSelection.model }],
        },
      },
      modelConfigId: "model",
    };
    const handle: FakeSessionHandle = {
      sessionId: input.sessionId,
      prompts,
      closedCount: () => closed,
      cancelledCount: () => cancelled,
      sendUpdate: (update) =>
        sessionUpdateHandler === undefined
          ? Effect.void
          : sessionUpdateHandler(
              normalizeAntigravitySessionUpdate({ sessionId: input.sessionId, update }),
            ),
    };
    input.onCreated?.(handle);

    return {
      handleRequestPermission: () => Effect.void,
      handleElicitation: () => Effect.void,
      handleMcpConnect: () => Effect.void,
      handleMcpMessage: () => Effect.void,
      handleMcpDisconnect: () => Effect.void,
      handleMcpNotification: () => Effect.void,
      handleReadTextFile: () => Effect.void,
      handleWriteTextFile: () => Effect.void,
      handleCreateTerminal: () => Effect.void,
      handleTerminalOutput: () => Effect.void,
      handleTerminalWaitForExit: () => Effect.void,
      handleTerminalKill: () => Effect.void,
      handleTerminalRelease: () => Effect.void,
      handleSessionUpdate: (handler) =>
        Effect.sync(() => {
          sessionUpdateHandler = handler;
        }),
      handleElicitationComplete: () => Effect.void,
      handleUnknownExtRequest: () => Effect.void,
      handleUnknownExtNotification: () => Effect.void,
      handleExtRequest: () => Effect.void,
      handleExtNotification: () => Effect.void,
      initialize: () => Effect.succeed(startResult.initializeResult),
      start: () => Effect.succeed(startResult),
      getEvents: () => Stream.fromQueue(eventsQueue),
      drainEvents: Effect.void,
      getModeState: Effect.succeed(undefined),
      getConfigOptions: Effect.succeed(modelConfigOptions),
      configOptionChanges: Stream.empty,
      newSession: () => Effect.succeed(startResult),
      loadSession: () => Effect.succeed(startResult),
      resumeSession: () => Effect.succeed(startResult),
      forkSession: () => Effect.succeed(startResult),
      listSessions: () => Effect.succeed({ sessions: [] }),
      closeSession: () =>
        Effect.sync(() => {
          closed += 1;
          return {};
        }),
      deleteSession: () => Effect.succeed({}),
      listProviders: Effect.succeed({ providers: [] }),
      setProvider: () => Effect.succeed({}),
      disableProvider: () => Effect.succeed({}),
      logout: Effect.succeed({}),
      prompt: (payload, promptOptions) =>
        Effect.gen(function* () {
          prompts.push(payload.prompt);
          if (promptOptions?.dispatched !== undefined) {
            yield* Deferred.succeed(promptOptions.dispatched, undefined);
          }
          return yield* input.onPrompt(handle, payload, prompts.length);
        }),
      cancel: Effect.sync(() => {
        cancelled += 1;
      }),
      setMode: () => Effect.succeed({}),
      setSessionModel: () => Effect.succeed({}),
      setConfigOption: () => Effect.succeed({ configOptions: modelConfigOptions }),
      setModel: () => Effect.void,
      request: () => Effect.succeed({}),
      notify: () => Effect.void,
    } satisfies AcpSessionRuntime.AcpSessionRuntime["Service"];
  });
}

const usage = { sessionUpdate: "usage_update", used: 4000, size: 1048576 } as const;
const bgCommand = {
  toolCallId: "call_bg_eval",
  kind: "execute",
  title: "run_command",
  rawInput: { CommandLine: "python run_eval.py", WaitMsBeforeAsync: 5000 },
} as const;

/**
 * Sets up a delegated Antigravity parent + child pair through the real Orchestrator, EffectWorker,
 * ProviderContinuationService, and AntigravityAdapterV2 backed by a temporary SQLite profile.
 * Returns handles after Child Run 1 detaches its outliving background command.
 */
function setupDelegatedBackgroundChild(input: {
  readonly scenario: string;
  readonly onChildExtraPrompt?: (
    handle: FakeSessionHandle,
    payload: Omit<EffectAcpSchema.PromptRequest, "sessionId">,
    promptIndex: number,
    childDbPath: string,
  ) => Effect.Effect<EffectAcpSchema.PromptResponse, EffectAcpErrors.AcpError>;
}) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* checkpointWorkspace(input.scenario);
    const profileDirectory = yield* fs.makeTempDirectoryScoped({
      prefix: `t3-agy-lifecycle-${input.scenario}-`,
    });
    const conversations = path.join(profileDirectory, "antigravity-acp", "conversations");
    yield* fs.makeDirectory(conversations, { recursive: true });

    const parentSessionId = `agy-parent-${input.scenario}`;
    const childSessionId = `agy-child-${input.scenario}`;
    const parentDbPath = path.join(conversations, `${parentSessionId}.db`);
    const childDbPath = path.join(conversations, `${childSessionId}.db`);
    const parentThreadId = ThreadId.make(`thread:${input.scenario}-parent`);

    const childHandles: Array<FakeSessionHandle> = [];
    let runtimeOrdinal = 0;
    const parentPromptStarted = yield* Deferred.make<void>();
    const releaseParentPrompt = yield* Deferred.make<void>();
    const childTurn1Settled = yield* Deferred.make<void>();
    const releaseChildTurn1WirePrompt = yield* Deferred.make<void>();
    const deferredFinalizeSchedules = yield* Queue.unbounded<Duration.Input>();
    const inactivityChecks = yield* Queue.unbounded<"done" | "rearm" | "retired">();
    const selfInvocation = yield* resolveSelfInvocation();

    const adapterLayer = Layer.effect(
      ProviderAdapterRegistry.ProviderAdapterRegistryV2,
      Effect.gen(function* () {
        const continuationRequests =
          yield* ProviderContinuationRequests.ProviderContinuationRequests;
        const adapter = yield* makeAntigravityAdapterV2({
          instanceId,
          profileDirectory,
          selfInvocation,
          continuationRequests,
          testHooks: {
            onDeferredFinalizeScheduled: (delay) =>
              Queue.offer(deferredFinalizeSchedules, delay).pipe(Effect.asVoid),
            onPromptInactivityCheck: (outcome) =>
              Queue.offer(inactivityChecks, outcome).pipe(Effect.asVoid),
          },
          withProcess: (_stop, task) => task,
          defaultModel: Effect.succeed(modelSelection.model),
          makeRuntime: () => {
            runtimeOrdinal += 1;
            const isParent = runtimeOrdinal === 1;
            const sessionId = isParent ? parentSessionId : childSessionId;
            return makeFakeAcpRuntime({
              sessionId,
              onCreated: (handle) => {
                if (!isParent) childHandles.push(handle);
              },
              onPrompt: (handle, payload, promptIndex) =>
                Effect.gen(function* () {
                  if (isParent) {
                    if (promptIndex === 1) {
                      yield* Deferred.succeed(parentPromptStarted, undefined);
                      yield* Deferred.await(releaseParentPrompt);
                    }
                    yield* handle.sendUpdate({
                      sessionUpdate: "agent_message_chunk",
                      content: { type: "text", text: "Parent done." },
                    });
                    writeSteps(parentDbPath, [
                      {
                        idx: promptIndex - 1,
                        type: STEP_PLANNER_RESPONSE,
                        status: STATUS_DONE,
                        payload: plannerPayload("Parent done."),
                      },
                    ]);
                    yield* handle.sendUpdate(usage);
                    return { stopReason: "end_turn" as const };
                  }
                  if (promptIndex === 1 && childHandles.length === 1) {
                    yield* handle.sendUpdate({
                      sessionUpdate: "agent_message_chunk",
                      content: {
                        type: "text",
                        text: "OLD PROGRESS: background command launched.",
                      },
                    });
                    yield* handle.sendUpdate({
                      sessionUpdate: "tool_call",
                      ...bgCommand,
                      status: "in_progress",
                    });
                    writeSteps(childDbPath, [
                      {
                        idx: 0,
                        type: STEP_PLANNER_RESPONSE,
                        status: STATUS_DONE,
                        payload: plannerPayload("OLD PROGRESS: background command launched."),
                      },
                    ]);
                    yield* handle.sendUpdate(usage);
                    yield* Deferred.succeed(childTurn1Settled, undefined);
                    yield* Deferred.await(releaseChildTurn1WirePrompt);
                    return { stopReason: "end_turn" as const };
                  }
                  if (input.onChildExtraPrompt !== undefined) {
                    return yield* input.onChildExtraPrompt(
                      handle,
                      payload,
                      promptIndex,
                      childDbPath,
                    );
                  }
                  return { stopReason: "end_turn" as const };
                }),
            });
          },
        });
        return {
          get: (requestedId) =>
            requestedId === instanceId
              ? Effect.succeed(adapter)
              : Effect.fail(
                  new ProviderAdapterRegistry.ProviderAdapterRegistryLookupError({
                    instanceId: requestedId,
                  }),
                ),
          list: () => Effect.succeed([instanceId]),
        };
      }),
    ).pipe(
      Layer.provide(Layer.mergeAll(IdAllocator.layer, TestProviderHost.layer())),
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );

    const harnessLayer = ProviderReplayHarness.layerWithRegistry(
      { name: input.scenario },
      adapterLayer,
      {
        runEffectWorker: false,
        settings: {
          providerInstances: {
            [instanceId]: {
              driver: ProviderDriverKind.make("antigravity"),
              enabled: true,
              config: {},
            },
          },
        },
      },
    );

    const runWithHarness = <A, E>(
      body: (ctx: {
        readonly orchestrator: Orchestrator.OrchestratorV2["Service"];
        readonly worker: EffectWorker.OrchestrationEffectWorkerV2["Service"];
        readonly parentThreadId: ThreadId;
        readonly childThreadId: ThreadId;
        readonly childSessionId: string;
        readonly profileDirectory: string;
        readonly childDbPath: string;
        readonly childHandle: FakeSessionHandle;
        readonly childHandles: ReadonlyArray<FakeSessionHandle>;
        readonly releaseChildTurn1WirePrompt: Deferred.Deferred<void>;
        readonly deferredFinalizeSchedules: Queue.Queue<Duration.Input>;
        readonly inactivityChecks: Queue.Queue<"done" | "rearm" | "retired">;
        readonly watch: (
          predicate: (event: OrchestrationV2DomainEvent) => boolean,
        ) => Effect.Effect<Fiber.Fiber<void>, never, never>;
      }) => Effect.Effect<
        A,
        E,
        Orchestrator.OrchestratorV2 | EffectWorker.OrchestrationEffectWorkerV2
      >,
    ) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const watch = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
          orchestrator.streamDomainEvents.pipe(
            Stream.filter(predicate),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped({ startImmediately: true }),
          );

        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make(`create-parent-${input.scenario}`),
          threadId: parentThreadId,
          projectId: ProjectId.make(`project:${input.scenario}`),
          title: "Parent",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
          createdBy: "user",
          creationSource: "web",
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`start-parent-${input.scenario}`),
          threadId: parentThreadId,
          messageId: MessageId.make(`message:${input.scenario}-parent-start`),
          text: "Delegate work",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        yield* worker.drain();
        yield* Deferred.await(parentPromptStarted);
        const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs[0]!;

        yield* orchestrator.dispatch({
          type: "delegated_task.request",
          commandId: CommandId.make(`delegate-${input.scenario}`),
          parentThreadId,
          parentRunId: parentRun.id,
          parentNodeId: parentRun.rootNodeId!,
          task: "Run eval and report final score",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          completionWake: "always",
          createdBy: "agent",
          creationSource: "mcp",
        });
        yield* worker.drain();
        const task = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents[0]!;
        const childThreadId = task.childThreadId!;

        const parentDone = yield* watch(
          (event) =>
            event.type === "run.updated" &&
            event.payload.id === parentRun.id &&
            event.payload.status === "completed",
        );
        yield* Deferred.succeed(releaseParentPrompt, undefined);
        yield* Fiber.join(parentDone);
        yield* worker.drain();

        yield* Deferred.await(childTurn1Settled);
        const childRun1Completed = yield* watch(
          (event) =>
            event.type === "run.updated" &&
            event.threadId === childThreadId &&
            event.payload.ordinal === 1 &&
            event.payload.status === "completed",
        );
        yield* TestClock.adjust("10 seconds");
        yield* Fiber.join(childRun1Completed);
        yield* worker.drain();

        const childHandle = childHandles[0]!;
        assert.isDefined(childHandle);
        yield* Queue.clear(deferredFinalizeSchedules);
        yield* Queue.clear(inactivityChecks);
        return yield* body({
          orchestrator,
          worker,
          parentThreadId,
          childThreadId,
          childSessionId,
          profileDirectory,
          childDbPath,
          childHandle,
          childHandles,
          releaseChildTurn1WirePrompt,
          deferredFinalizeSchedules,
          inactivityChecks,
          watch: (predicate) => watch(predicate) as Effect.Effect<Fiber.Fiber<void>, never, never>,
        });
      }).pipe(Effect.provide(harnessLayer), Effect.scoped);

    return { runWithHarness };
  });
}

describe("Antigravity execution lifecycle integration", () => {
  // Cross-layer integration + Wave 0 + Scenarios 1 & 9:
  // Background callback -> continuation 503 4s backoff -> auto-settle blocked -> native retry
  // succeeds -> delegated result delivered to parent -> child session released cleanly.
  it.effect(
    "keeps continuation open across 503 4s native retry, blocks premature stale report & auto-settle kill, and delivers final result before releasing session",
    () =>
      Effect.gen(function* () {
        const { runWithHarness } = yield* setupDelegatedBackgroundChild({
          scenario: "agy-503-retry-ok",
        });
        yield* runWithHarness(
          ({
            orchestrator,
            worker,
            parentThreadId,
            childThreadId,
            childDbPath,
            childHandle,
            releaseChildTurn1WirePrompt,
            watch,
          }) =>
            Effect.gen(function* () {
              const childRun2Created = yield* watch(
                (event) =>
                  event.type === "run.created" &&
                  event.threadId === childThreadId &&
                  event.payload.ordinal === 2,
              );
              const childRun2Running = yield* watch(
                (event) =>
                  event.type === "run.updated" &&
                  event.threadId === childThreadId &&
                  event.payload.ordinal === 2 &&
                  event.payload.status === "running",
              );
              yield* childHandle.sendUpdate({
                sessionUpdate: "tool_call_update",
                ...bgCommand,
                status: "completed",
                rawOutput: { output: "eval finished: score=99.4", exit_code: 0 },
              });
              yield* Fiber.join(childRun2Created);
              yield* worker.drain();
              yield* Fiber.join(childRun2Running);

              writeSteps(childDbPath, [
                {
                  idx: 1,
                  type: STEP_SYSTEM_MESSAGE,
                  status: STATUS_DONE,
                  payload: Buffer.from("priority=MESSAGE_PRIORITY_HIGH command finished"),
                },
                {
                  idx: 2,
                  type: STEP_PLANNER_RESPONSE,
                  status: STATUS_ERROR,
                  payload: Buffer.from("HTTP 503): The service is currently unavailable."),
                },
                {
                  idx: 3,
                  type: STEP_ERROR_MESSAGE,
                  status: STATUS_DONE,
                  payload: HTTP_503_ATTEMPT_1,
                },
              ]);
              yield* childHandle.sendUpdate(usage);

              yield* TestClock.adjust("3 seconds");
              yield* TestClock.adjust("1 millis");

              const childAt3s = yield* orchestrator.getThreadProjection(childThreadId);
              assert.equal(
                childAt3s.runs.find((run) => run.ordinal === 2)?.status,
                "running",
                "continuation must stay running during 4s native 503 retry backoff",
              );
              assert.isNull(
                (yield* orchestrator.getThreadProjection(parentThreadId)).subagents[0]!.result,
                "parent must not receive stale Run 1 progress while Run 2 is retrying",
              );
              assert.lengthOf(
                childHandle.prompts,
                1,
                "adapter must not send a competing continue prompt during native retry",
              );

              // Scenario 9: auto-settle triggered during recovery must NOT detach/close the session.
              const autoSettleDuringRetry = yield* orchestrator
                .dispatch({
                  type: "thread.auto-settle",
                  commandId: CommandId.make("auto-settle-during-retry"),
                  threadId: childThreadId,
                  snapshotAt: childAt3s.thread.updatedAt,
                })
                .pipe(Effect.exit);
              assert.isTrue(Exit.isFailure(autoSettleDuringRetry));
              assert.equal(childHandle.closedCount(), 0);

              // At t=4s native retry launches step 4, then completes at t=6s.
              yield* TestClock.adjust("1 second");
              writeSteps(childDbPath, [
                {
                  idx: 4,
                  type: STEP_PLANNER_RESPONSE,
                  status: STATUS_RUNNING,
                  payload: plannerPayload("Retrying..."),
                },
              ]);
              yield* TestClock.adjust("2 seconds");
              writeSteps(childDbPath, [
                {
                  idx: 4,
                  type: STEP_PLANNER_RESPONSE,
                  status: STATUS_DONE,
                  payload: plannerPayload("FINAL SCORE: 99.4 (verified after native retry)"),
                },
              ]);
              const parentDelivered = yield* watch(
                (event) =>
                  event.type === "subagent.updated" &&
                  event.threadId === parentThreadId &&
                  event.payload.status === "completed",
              );
              yield* childHandle.sendUpdate({
                sessionUpdate: "agent_message_chunk",
                content: {
                  type: "text",
                  text: "FINAL SCORE: 99.4 (verified after native retry)",
                },
              });
              yield* childHandle.sendUpdate(usage);
              yield* Deferred.succeed(releaseChildTurn1WirePrompt, undefined);
              yield* TestClock.adjust("15 seconds");
              yield* TestClock.adjust("3 seconds");
              yield* Fiber.join(parentDelivered);
              yield* worker.drain();

              const parentFinal = yield* orchestrator.getThreadProjection(parentThreadId);
              assert.equal(parentFinal.subagents[0]!.status, "completed");
              assert.equal(
                parentFinal.subagents[0]!.result,
                "FINAL SCORE: 99.4 (verified after native retry)",
              );
              const childFinal = yield* orchestrator.getThreadProjection(childThreadId);
              assert.isTrue(
                childFinal.providerSessions.every((session) => session.status === "stopped"),
                "child session releases cleanly only after true terminal delivery",
              );
              assert.isAtLeast(childHandle.closedCount(), 1);
              assert.equal(childHandle.prompts.length, 1);
            }),
        );
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)), Effect.scoped),
  );

  // B1 regression: 503 native retry recovers into sustained advancing assistant generation
  // (every 6s > 12 rounds) and completes cleanly without false UNAVAILABLE kill.
  it.effect(
    "keeps long-running generation alive after 503 native retry recovers and streams advancing assistant chunks past 2m",
    () =>
      Effect.gen(function* () {
        const { runWithHarness } = yield* setupDelegatedBackgroundChild({
          scenario: "agy-503-retry-sustained-generation",
        });
        yield* runWithHarness(
          ({
            orchestrator,
            worker,
            parentThreadId,
            childThreadId,
            childDbPath,
            childHandle,
            releaseChildTurn1WirePrompt,
            watch,
          }) =>
            Effect.gen(function* () {
              const childRun2Created = yield* watch(
                (event) =>
                  event.type === "run.created" &&
                  event.threadId === childThreadId &&
                  event.payload.ordinal === 2,
              );
              const childRun2Running = yield* watch(
                (event) =>
                  event.type === "run.updated" &&
                  event.threadId === childThreadId &&
                  event.payload.ordinal === 2 &&
                  event.payload.status === "running",
              );
              yield* childHandle.sendUpdate({
                sessionUpdate: "tool_call_update",
                ...bgCommand,
                status: "completed",
                rawOutput: { output: "eval finished: score=99.4", exit_code: 0 },
              });
              yield* Fiber.join(childRun2Created);
              yield* worker.drain();
              yield* Fiber.join(childRun2Running);

              writeSteps(childDbPath, [
                {
                  idx: 1,
                  type: STEP_SYSTEM_MESSAGE,
                  status: STATUS_DONE,
                  payload: Buffer.from("priority=MESSAGE_PRIORITY_HIGH command finished"),
                },
                {
                  idx: 2,
                  type: STEP_PLANNER_RESPONSE,
                  status: STATUS_ERROR,
                  payload: Buffer.from("HTTP 503): The service is currently unavailable."),
                },
                {
                  idx: 3,
                  type: STEP_ERROR_MESSAGE,
                  status: STATUS_DONE,
                  payload: HTTP_503_ATTEMPT_1,
                },
              ]);
              yield* childHandle.sendUpdate(usage);

              yield* TestClock.adjust("3 seconds");
              writeSteps(childDbPath, [
                {
                  idx: 4,
                  type: STEP_PLANNER_RESPONSE,
                  status: STATUS_RUNNING,
                  payload: plannerPayload("Streaming sustained answer..."),
                },
              ]);

              // Stream advancing non-empty assistant chunks every 6s for 20 rounds (120s total, well past round 12).
              let streamed = "";
              for (let round = 1; round <= 20; round += 1) {
                yield* TestClock.adjust("6 seconds");
                const piece = `Chunk-${round} verified output. `;
                streamed += piece;
                yield* childHandle.sendUpdate({
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: piece },
                });
                yield* Effect.yieldNow;
              }
              const childMid = yield* orchestrator.getThreadProjection(childThreadId);
              const run2Mid = childMid.runs.find((run) => run.ordinal === 2);
              const parentMid = yield* orchestrator.getThreadProjection(parentThreadId);
              assert.equal(
                run2Mid?.status,
                "running",
                `healthy sustained generation after 503 recovery must stay running past round 12 (run=${JSON.stringify(run2Mid)}, subagent=${JSON.stringify(parentMid.subagents[0])})`,
              );

              const finalLine = "FINAL SCORE: 99.4 (sustained post-503 recovery)";
              writeSteps(childDbPath, [
                {
                  idx: 4,
                  type: STEP_PLANNER_RESPONSE,
                  status: STATUS_DONE,
                  payload: plannerPayload(`${streamed}${finalLine}`),
                },
              ]);
              const parentDelivered = yield* watch(
                (event) =>
                  event.type === "subagent.updated" &&
                  event.threadId === parentThreadId &&
                  event.payload.status === "completed",
              );
              yield* childHandle.sendUpdate({
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: finalLine },
              });
              yield* childHandle.sendUpdate(usage);
              yield* Deferred.succeed(releaseChildTurn1WirePrompt, undefined);
              yield* TestClock.adjust("15 seconds");
              yield* TestClock.adjust("3 seconds");
              yield* Fiber.join(parentDelivered);
              yield* worker.drain();

              const parentFinal = yield* orchestrator.getThreadProjection(parentThreadId);
              assert.equal(parentFinal.subagents[0]!.status, "completed");
              assert.include(parentFinal.subagents[0]!.result ?? "", finalLine);
              assert.equal(childHandle.prompts.length, 1);
            }),
        );
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)), Effect.scoped),
  );

  // Scenarios 2 & 7 + Cross-layer failure delivery:
  // When native retries exhaust with only old progress from Run 1, Run 2 fails explicitly and the
  // parent receives a failed task with the 503 error (never Run 1's stale progress), then releases.
  it.effect(
    "reports explicit failure to parent (never stale Run 1 progress) when native 503 retries exhaust",
    () =>
      Effect.gen(function* () {
        let extraErrorIdx = 4;
        const { runWithHarness } = yield* setupDelegatedBackgroundChild({
          scenario: "agy-503-exhausted",
          onChildExtraPrompt: (_handle, _payload, _promptIndex, dbPath) =>
            Effect.sync(() => {
              extraErrorIdx += 1;
              writeSteps(dbPath, [
                {
                  idx: extraErrorIdx,
                  type: STEP_ERROR_MESSAGE,
                  status: STATUS_DONE,
                  payload: HTTP_503_TERMINATED,
                },
              ]);
              return { stopReason: "end_turn" as const };
            }),
        });
        yield* runWithHarness(
          ({
            orchestrator,
            worker,
            parentThreadId,
            childThreadId,
            childDbPath,
            childHandle,
            releaseChildTurn1WirePrompt,
            watch,
          }) =>
            Effect.gen(function* () {
              const childRun2Created = yield* watch(
                (event) =>
                  event.type === "run.created" &&
                  event.threadId === childThreadId &&
                  event.payload.ordinal === 2,
              );
              const childRun2Running = yield* watch(
                (event) =>
                  event.type === "run.updated" &&
                  event.threadId === childThreadId &&
                  event.payload.ordinal === 2 &&
                  event.payload.status === "running",
              );
              yield* childHandle.sendUpdate({
                sessionUpdate: "tool_call_update",
                ...bgCommand,
                status: "completed",
                rawOutput: { output: "eval finished", exit_code: 0 },
              });
              yield* Fiber.join(childRun2Created);
              yield* worker.drain();
              yield* Fiber.join(childRun2Running);

              // First attempt 503 (native retrying).
              writeSteps(childDbPath, [
                {
                  idx: 1,
                  type: STEP_SYSTEM_MESSAGE,
                  status: STATUS_DONE,
                  payload: Buffer.from("priority=MESSAGE_PRIORITY_HIGH command finished"),
                },
                {
                  idx: 2,
                  type: STEP_PLANNER_RESPONSE,
                  status: STATUS_ERROR,
                  payload: Buffer.from("HTTP 503): unavailable"),
                },
                {
                  idx: 3,
                  type: STEP_ERROR_MESSAGE,
                  status: STATUS_DONE,
                  payload: HTTP_503_ATTEMPT_1,
                },
              ]);
              yield* childHandle.sendUpdate(usage);
              yield* TestClock.adjust("3 seconds");
              yield* TestClock.adjust("1 millis");
              assert.equal(
                (yield* orchestrator.getThreadProjection(childThreadId)).runs.find(
                  (run) => run.ordinal === 2,
                )?.status,
                "running",
              );

              assert.equal(
                childHandle.prompts.length,
                1,
                "native 503 retrying must not trigger competing continue prompts",
              );

              // Native exhausts its own retries and writes terminal 503 error.
              // Bounded Tier A/B recovery retries with backoff; if 503 continues exhausting all
              // budgets, it still fails explicitly to parent without stale Run 1 progress.
              const parentFailed = yield* watch(
                (event) =>
                  event.type === "subagent.updated" &&
                  event.threadId === parentThreadId &&
                  event.payload.status === "failed",
              );
              const childDetached = yield* watch(
                (event) =>
                  event.type === "provider-session.detached" && event.threadId === childThreadId,
              );
              writeSteps(childDbPath, [
                {
                  idx: 4,
                  type: STEP_ERROR_MESSAGE,
                  status: STATUS_DONE,
                  payload: HTTP_503_TERMINATED,
                },
              ]);
              yield* Deferred.succeed(releaseChildTurn1WirePrompt, undefined);
              yield* Effect.yieldNow;
              for (let step = 0; step < 50; step += 1) {
                if (parentFailed.pollUnsafe() !== undefined) break;
                yield* TestClock.adjust("2 seconds");
                yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 2)));
              }
              yield* Fiber.join(parentFailed);
              yield* Fiber.join(childDetached);
              yield* worker.drain();

              const parentFinal = yield* orchestrator.getThreadProjection(parentThreadId);
              assert.equal(parentFinal.subagents[0]!.status, "failed");
              assert.include(
                parentFinal.subagents[0]!.result ?? "",
                "service is currently unavailable",
              );
              assert.notInclude(parentFinal.subagents[0]!.result ?? "", "OLD PROGRESS");
              assert.isAbove(
                childHandle.prompts.length,
                1,
                "terminal 503 triggers bounded automatic recovery attempts before failing closed",
              );
              const childFinal = yield* orchestrator.getThreadProjection(childThreadId);
              assert.isTrue(
                childFinal.providerSessions.every((session) => session.status === "stopped"),
                "child session releases cleanly after terminal failure delivery",
              );
            }),
        );
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)), Effect.scoped),
  );

  // Scenario 2b: Native retry stalls past the 30s bound with a resumable EOF error (after
  // `reachedModel`) -> exposes the underlying error WITHOUT issuing a competing `continue` prompt.
  it.effect(
    "fails explicitly without competing continue when native EOF retry stalls past the 30s bound",
    () =>
      Effect.gen(function* () {
        const { runWithHarness } = yield* setupDelegatedBackgroundChild({
          scenario: "agy-eof-stall",
        });
        yield* runWithHarness(
          ({
            orchestrator,
            worker,
            parentThreadId,
            childThreadId,
            childDbPath,
            childHandle,
            releaseChildTurn1WirePrompt,
            deferredFinalizeSchedules,
            watch,
          }) =>
            Effect.gen(function* () {
              const childRun2Created = yield* watch(
                (event) =>
                  event.type === "run.created" &&
                  event.threadId === childThreadId &&
                  event.payload.ordinal === 2,
              );
              const childRun2Running = yield* watch(
                (event) =>
                  event.type === "run.updated" &&
                  event.threadId === childThreadId &&
                  event.payload.ordinal === 2 &&
                  event.payload.status === "running",
              );
              yield* childHandle.sendUpdate({
                sessionUpdate: "tool_call_update",
                ...bgCommand,
                status: "completed",
                rawOutput: { output: "done", exit_code: 0 },
              });
              yield* Fiber.join(childRun2Created);
              yield* worker.drain();
              yield* Fiber.join(childRun2Running);

              // Reached model + EOF attempt 1 + RUNNING retry step that stalls past 30s.
              writeSteps(childDbPath, [
                {
                  idx: 1,
                  type: STEP_SYSTEM_MESSAGE,
                  status: STATUS_DONE,
                  payload: Buffer.from("priority=MESSAGE_PRIORITY_HIGH command finished"),
                },
                {
                  idx: 2,
                  type: STEP_PLANNER_RESPONSE,
                  status: STATUS_DONE,
                  payload: plannerPayload("Starting check..."),
                },
                {
                  idx: 3,
                  type: STEP_ERROR_MESSAGE,
                  status: STATUS_DONE,
                  payload: EOF_RETRY_ATTEMPT_1,
                },
                {
                  idx: 4,
                  type: STEP_PLANNER_RESPONSE,
                  status: STATUS_RUNNING,
                  payload: plannerPayload(""),
                },
              ]);
              const parentFailed = yield* watch(
                (event) =>
                  event.type === "subagent.updated" &&
                  event.threadId === parentThreadId &&
                  event.payload.status === "failed",
              );
              const childDetached = yield* watch(
                (event) =>
                  event.type === "provider-session.detached" && event.threadId === childThreadId,
              );
              yield* Queue.clear(deferredFinalizeSchedules);
              yield* childHandle.sendUpdate(usage);
              yield* Queue.take(deferredFinalizeSchedules);
              yield* Deferred.succeed(releaseChildTurn1WirePrompt, undefined);
              yield* TestClock.adjust("3 seconds");
              // EOF_RETRY_ATTEMPT_1 specifies `retrying in 2s` -> bound is 60s + 2s = 62s (31 polls).
              for (let step = 0; step < 32; step += 1) {
                if (parentFailed.pollUnsafe() !== undefined) break;
                const next = yield* Effect.race(
                  Queue.take(deferredFinalizeSchedules).pipe(Effect.as("more" as const)),
                  Fiber.await(parentFailed).pipe(Effect.as("done" as const)),
                );
                if (next === "done") break;
                yield* TestClock.adjust("2 seconds");
              }
              yield* Fiber.join(parentFailed);
              yield* Fiber.join(childDetached);
              yield* worker.drain();

              const parentFinal = yield* orchestrator.getThreadProjection(parentThreadId);
              assert.equal(parentFinal.subagents[0]!.status, "failed");
              assert.include(parentFinal.subagents[0]!.result ?? "", "network issue");
              assert.notInclude(parentFinal.subagents[0]!.result ?? "", "OLD PROGRESS");
              assert.equal(
                childHandle.prompts.length,
                1,
                "stalled native EOF retry timeout must NOT send a competing continue prompt",
              );
              const childFinal = yield* orchestrator.getThreadProjection(childThreadId);
              assert.isTrue(
                childFinal.providerSessions.every((session) => session.status === "stopped"),
                "child session must release cleanly after EOF retry stall timeout despite RUNNING step",
              );
            }),
        );
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)), Effect.scoped),
  );

  // Scenario 3 & Scenario 4:
  // User explicitly stops during 503 native recovery -> settles immediately as interrupted (no
  // automatic recovery); a subsequent fresh user prompt completes normally despite historical error.
  it.effect(
    "honors explicit user Stop during 503 recovery without auto-recovery, and lets a later request succeed after historical error",
    () =>
      Effect.gen(function* () {
        const { runWithHarness } = yield* setupDelegatedBackgroundChild({
          scenario: "agy-stop-and-fresh",
          onChildExtraPrompt: (handle, _payload, promptIndex, childDbPath) =>
            Effect.gen(function* () {
              const baseIdx = 10 + promptIndex * 2;
              yield* handle.sendUpdate({
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "FRESH REQUEST SUCCEEDED" },
              });
              writeSteps(childDbPath, [
                {
                  idx: baseIdx,
                  type: STEP_USER_INPUT,
                  status: STATUS_DONE,
                  payload: Buffer.from("Fresh user prompt"),
                },
                {
                  idx: baseIdx + 1,
                  type: STEP_PLANNER_RESPONSE,
                  status: STATUS_DONE,
                  payload: plannerPayload("FRESH REQUEST SUCCEEDED"),
                },
              ]);
              yield* handle.sendUpdate(usage);
              return { stopReason: "end_turn" as const };
            }),
        });
        yield* runWithHarness(
          ({
            orchestrator,
            worker,
            childThreadId,
            childDbPath,
            childHandle,
            childHandles,
            releaseChildTurn1WirePrompt,
            watch,
          }) =>
            Effect.gen(function* () {
              const childRun2Created = yield* watch(
                (event) =>
                  event.type === "run.created" &&
                  event.threadId === childThreadId &&
                  event.payload.ordinal === 2,
              );
              const childRun2Running = yield* watch(
                (event) =>
                  event.type === "run.updated" &&
                  event.threadId === childThreadId &&
                  event.payload.ordinal === 2 &&
                  event.payload.status === "running",
              );
              yield* childHandle.sendUpdate({
                sessionUpdate: "tool_call_update",
                ...bgCommand,
                status: "completed",
                rawOutput: { output: "eval finished", exit_code: 0 },
              });
              yield* Fiber.join(childRun2Created);
              yield* worker.drain();
              yield* Fiber.join(childRun2Running);

              // Resumable EOF retry after reaching the model (`resumeWith: "continue"` eligible):
              // explicit Stop must still win without sending automatic `continue`.
              writeSteps(childDbPath, [
                {
                  idx: 1,
                  type: STEP_SYSTEM_MESSAGE,
                  status: STATUS_DONE,
                  payload: Buffer.from("priority=MESSAGE_PRIORITY_HIGH wake"),
                },
                {
                  idx: 2,
                  type: STEP_PLANNER_RESPONSE,
                  status: STATUS_DONE,
                  payload: plannerPayload("Checking..."),
                },
                {
                  idx: 3,
                  type: STEP_ERROR_MESSAGE,
                  status: STATUS_DONE,
                  payload: EOF_RETRY_ATTEMPT_1,
                },
              ]);
              yield* childHandle.sendUpdate(usage);
              yield* TestClock.adjust("3 seconds");
              yield* TestClock.adjust("1 millis");

              // User clicks Stop during recovery.
              const childRun2 = (yield* orchestrator.getThreadProjection(childThreadId)).runs.find(
                (run) => run.ordinal === 2,
              )!;
              assert.equal(childRun2.status, "running");
              const childRun2Interrupted = yield* watch(
                (event) =>
                  event.type === "run.updated" &&
                  event.threadId === childThreadId &&
                  event.payload.ordinal === 2 &&
                  event.payload.status === "interrupted",
              );
              yield* Deferred.succeed(releaseChildTurn1WirePrompt, undefined);
              yield* orchestrator.dispatch({
                type: "run.interrupt",
                commandId: CommandId.make("stop-during-503-retry"),
                threadId: childThreadId,
                runId: childRun2.id,
              });
              yield* worker.drain();
              yield* Fiber.join(childRun2Interrupted);
              yield* worker.drain();

              assert.equal(childHandle.prompts.length, 1, "Stop must suppress any auto-recovery");

              // Scenario 4: A brand-new user prompt after the historical 503 completes cleanly.
              const childRun3Completed = yield* watch(
                (event) =>
                  event.type === "run.updated" &&
                  event.threadId === childThreadId &&
                  event.payload.ordinal === 3 &&
                  event.payload.status === "completed",
              );
              yield* orchestrator.dispatch({
                type: "message.dispatch",
                commandId: CommandId.make("fresh-request-after-error"),
                threadId: childThreadId,
                messageId: MessageId.make("message:fresh-after-error"),
                text: "Summarize current status",
                attachments: [],
                dispatchMode: { type: "start_immediately" },
                createdBy: "user",
                creationSource: "web",
              });
              yield* worker.drain();
              yield* Fiber.join(childRun3Completed);

              const childFinal = yield* orchestrator.getThreadProjection(childThreadId);
              assert.equal(childFinal.runs.find((run) => run.ordinal === 3)?.status, "completed");
              assert.isTrue(
                childFinal.messages.some(
                  (message) =>
                    message.role === "assistant" &&
                    message.text.includes("FRESH REQUEST SUCCEEDED"),
                ),
              );
              assert.isAtLeast(childHandles.length, 1);
            }),
        );
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)), Effect.scoped),
  );

  // Scenario 5: continuation already produced output + DONE step BEFORE T3 took over continuation.
  it.effect(
    "captures pre-takeover continuation output and native completion anchored at the prior turn cursor",
    () =>
      Effect.gen(function* () {
        const { runWithHarness } = yield* setupDelegatedBackgroundChild({
          scenario: "agy-pre-takeover-output",
        });
        yield* runWithHarness(
          ({
            orchestrator,
            worker,
            parentThreadId,
            childThreadId,
            childDbPath,
            childHandle,
            releaseChildTurn1WirePrompt,
            watch,
          }) =>
            Effect.gen(function* () {
              // Native finishes background command AND writes wake reply BEFORE Run 2 even starts.
              writeSteps(childDbPath, [
                {
                  idx: 1,
                  type: STEP_SYSTEM_MESSAGE,
                  status: STATUS_DONE,
                  payload: Buffer.from("priority=MESSAGE_PRIORITY_HIGH command finished"),
                },
                {
                  idx: 2,
                  type: STEP_PLANNER_RESPONSE,
                  status: STATUS_DONE,
                  payload: plannerPayload("PRE-TAKEOVER VERIFIED REPLY"),
                },
              ]);
              const childRun2Created = yield* watch(
                (event) =>
                  event.type === "run.created" &&
                  event.threadId === childThreadId &&
                  event.payload.ordinal === 2,
              );
              const parentDelivered = yield* watch(
                (event) =>
                  event.type === "subagent.updated" &&
                  event.threadId === parentThreadId &&
                  event.payload.status === "completed",
              );

              // Stream completion, assistant text, and closing usage_update before worker drains Run 2.
              yield* childHandle.sendUpdate({
                sessionUpdate: "tool_call_update",
                ...bgCommand,
                status: "completed",
                rawOutput: { output: "done", exit_code: 0 },
              });
              yield* childHandle.sendUpdate({
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "PRE-TAKEOVER VERIFIED REPLY" },
              });
              yield* childHandle.sendUpdate(usage);
              yield* Deferred.succeed(releaseChildTurn1WirePrompt, undefined);

              yield* Fiber.join(childRun2Created);
              yield* worker.drain();
              yield* TestClock.adjust("3 seconds");
              yield* Fiber.join(parentDelivered);
              yield* worker.drain();

              const parentFinal = yield* orchestrator.getThreadProjection(parentThreadId);
              assert.equal(parentFinal.subagents[0]!.status, "completed");
              assert.equal(parentFinal.subagents[0]!.result, "PRE-TAKEOVER VERIFIED REPLY");
            }),
        );
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)), Effect.scoped),
  );

  // Scenario 8: Native DB temporarily unreadable -> bounded wait; if permanently unreadable, fails
  // explicitly rather than masquerading as completed.
  it.effect(
    "waits boundedly when native DB is locked and exposes explicit failure if it stays unreadable",
    () =>
      Effect.gen(function* () {
        const { runWithHarness } = yield* setupDelegatedBackgroundChild({
          scenario: "agy-locked-db",
        });
        yield* runWithHarness(
          ({
            orchestrator,
            worker,
            parentThreadId,
            childThreadId,
            childDbPath,
            childHandle,
            releaseChildTurn1WirePrompt,
            deferredFinalizeSchedules,
            watch,
          }) =>
            Effect.gen(function* () {
              const childRun2Created = yield* watch(
                (event) =>
                  event.type === "run.created" &&
                  event.threadId === childThreadId &&
                  event.payload.ordinal === 2,
              );
              const childRun2Running = yield* watch(
                (event) =>
                  event.type === "run.updated" &&
                  event.threadId === childThreadId &&
                  event.payload.ordinal === 2 &&
                  event.payload.status === "running",
              );
              yield* childHandle.sendUpdate({
                sessionUpdate: "tool_call_update",
                ...bgCommand,
                status: "completed",
                rawOutput: { output: "done", exit_code: 0 },
              });
              yield* Fiber.join(childRun2Created);
              yield* worker.drain();
              yield* Fiber.join(childRun2Running);

              const parentFailed = yield* watch(
                (event) =>
                  event.type === "subagent.updated" &&
                  event.threadId === parentThreadId &&
                  event.payload.status === "failed",
              );
              const childDetached = yield* watch(
                (event) =>
                  event.type === "provider-session.detached" && event.threadId === childThreadId,
              );

              // Hold EXCLUSIVE SQLite lock across the 3s debounce + 10s bounded indeterminate wait.
              const lockDb = new NodeSqlite.DatabaseSync(childDbPath);
              try {
                lockDb.exec("BEGIN EXCLUSIVE");
                yield* Queue.clear(deferredFinalizeSchedules);
                yield* childHandle.sendUpdate(usage);
                yield* Queue.take(deferredFinalizeSchedules);
                // At 3s + 4s (within 10s bound): still running, never pretending completed.
                yield* TestClock.adjust("3 seconds");
                yield* Queue.take(deferredFinalizeSchedules);
                yield* TestClock.adjust("2 seconds");
                yield* Queue.take(deferredFinalizeSchedules);
                yield* TestClock.adjust("2 seconds");
                yield* Queue.take(deferredFinalizeSchedules);
                assert.equal(
                  (yield* orchestrator.getThreadProjection(childThreadId)).runs.find(
                    (run) => run.ordinal === 2,
                  )?.status,
                  "running",
                  "unreadable DB must wait within its bound rather than pretending completed",
                );
                // Past the 30s indeterminate wait bound: fails explicitly.
                yield* Deferred.succeed(releaseChildTurn1WirePrompt, undefined);
                for (let step = 0; step < 15; step += 1) {
                  if (parentFailed.pollUnsafe() !== undefined) break;
                  yield* TestClock.adjust("2 seconds");
                  if (step < 14 && parentFailed.pollUnsafe() === undefined) {
                    yield* Effect.race(
                      Queue.take(deferredFinalizeSchedules),
                      Fiber.await(parentFailed),
                    );
                  }
                }
                yield* Fiber.join(parentFailed);
                yield* Fiber.join(childDetached);
              } finally {
                lockDb.exec("COMMIT");
                lockDb.close();
              }
              yield* worker.drain();

              const parentFinal = yield* orchestrator.getThreadProjection(parentThreadId);
              assert.equal(parentFinal.subagents[0]!.status, "failed");
              assert.include(parentFinal.subagents[0]!.result ?? "", "native session log");
              assert.notInclude(parentFinal.subagents[0]!.result ?? "", "OLD PROGRESS");
              const childFinal = yield* orchestrator.getThreadProjection(childThreadId);
              assert.isTrue(
                childFinal.providerSessions.every((session) => session.status === "stopped"),
                "child session must release cleanly after locked-DB timeout",
              );
            }),
        );
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)), Effect.scoped),
  );

  // Scenario 8a: Native DB is temporarily locked within the 10s bound, then unlocks with a completed
  // reply -> recovers cleanly without failing or returning stale progress.
  it.effect(
    "completes cleanly when a temporarily locked native DB recovers within the bounded wait",
    () =>
      Effect.gen(function* () {
        const { runWithHarness } = yield* setupDelegatedBackgroundChild({
          scenario: "agy-locked-db-recovers",
        });
        yield* runWithHarness(
          ({
            orchestrator,
            worker,
            parentThreadId,
            childThreadId,
            childDbPath,
            childHandle,
            releaseChildTurn1WirePrompt,
            deferredFinalizeSchedules,
            watch,
          }) =>
            Effect.gen(function* () {
              const childRun2Created = yield* watch(
                (event) =>
                  event.type === "run.created" &&
                  event.threadId === childThreadId &&
                  event.payload.ordinal === 2,
              );
              const childRun2Running = yield* watch(
                (event) =>
                  event.type === "run.updated" &&
                  event.threadId === childThreadId &&
                  event.payload.ordinal === 2 &&
                  event.payload.status === "running",
              );
              yield* childHandle.sendUpdate({
                sessionUpdate: "tool_call_update",
                ...bgCommand,
                status: "completed",
                rawOutput: { output: "done", exit_code: 0 },
              });
              yield* Fiber.join(childRun2Created);
              yield* worker.drain();
              yield* Fiber.join(childRun2Running);

              const parentCompleted = yield* watch(
                (event) =>
                  event.type === "subagent.updated" &&
                  event.threadId === parentThreadId &&
                  event.payload.status === "completed",
              );
              const lockDb = new NodeSqlite.DatabaseSync(childDbPath);
              try {
                lockDb.exec("BEGIN EXCLUSIVE");
                yield* childHandle.sendUpdate({
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: "RECOVERED AFTER BRIEF DB LOCK" },
                });
                yield* Queue.clear(deferredFinalizeSchedules);
                yield* childHandle.sendUpdate(usage);
                yield* Queue.take(deferredFinalizeSchedules);
                yield* TestClock.adjust("3 seconds");
                yield* Queue.take(deferredFinalizeSchedules);
                yield* TestClock.adjust("2 seconds");
                yield* Queue.take(deferredFinalizeSchedules);
                assert.equal(
                  (yield* orchestrator.getThreadProjection(childThreadId)).runs.find(
                    (run) => run.ordinal === 2,
                  )?.status,
                  "running",
                );
              } finally {
                lockDb.exec("COMMIT");
                lockDb.close();
              }

              writeSteps(childDbPath, [
                {
                  idx: 1,
                  type: STEP_SYSTEM_MESSAGE,
                  status: STATUS_DONE,
                  payload: Buffer.from("priority=MESSAGE_PRIORITY_HIGH command finished"),
                },
                {
                  idx: 2,
                  type: STEP_PLANNER_RESPONSE,
                  status: STATUS_DONE,
                  payload: plannerPayload("RECOVERED AFTER BRIEF DB LOCK"),
                },
              ]);
              yield* Deferred.succeed(releaseChildTurn1WirePrompt, undefined);
              yield* TestClock.adjust("2 seconds");
              yield* Fiber.join(parentCompleted);
              yield* worker.drain();

              const parentFinal = yield* orchestrator.getThreadProjection(parentThreadId);
              assert.equal(parentFinal.subagents[0]!.status, "completed");
              assert.equal(parentFinal.subagents[0]!.result, "RECOVERED AFTER BRIEF DB LOCK");
            }),
        );
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)), Effect.scoped),
  );

  // Scenario 10: Native 503 retry concurrent with a new user steer message -> cancels the old
  // retry poll cleanly, runs the user's new prompt on the live session, and completes truthfully.
  it.effect(
    "handles a concurrent user message during native 503 retry without killing or corrupting the turn",
    () =>
      Effect.gen(function* () {
        const steerReceived = yield* Deferred.make<string>();
        const { runWithHarness } = yield* setupDelegatedBackgroundChild({
          scenario: "agy-retry-concurrent-user",
          onChildExtraPrompt: (handle, payload, _promptIndex, childDbPath) =>
            Effect.gen(function* () {
              const text = payload.prompt
                .flatMap((block) => (block.type === "text" ? [block.text] : []))
                .join("\n");
              yield* Deferred.succeed(steerReceived, text);
              // Native cancels its in-flight 503 retry step 4, processes user's steer, and answers.
              writeSteps(childDbPath, [
                {
                  idx: 4,
                  type: STEP_PLANNER_RESPONSE,
                  status: STATUS_CANCELED,
                  payload: plannerPayload(""),
                },
                {
                  idx: 5,
                  type: STEP_USER_INPUT,
                  status: STATUS_DONE,
                  payload: Buffer.from(text),
                },
                {
                  idx: 6,
                  type: STEP_PLANNER_RESPONSE,
                  status: STATUS_DONE,
                  payload: plannerPayload("USER STEER ANSWERED CLEANLY"),
                },
              ]);
              yield* handle.sendUpdate({
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "USER STEER ANSWERED CLEANLY" },
              });
              yield* handle.sendUpdate(usage);
              return { stopReason: "end_turn" as const };
            }),
        });
        yield* runWithHarness(
          ({
            orchestrator,
            worker,
            parentThreadId,
            childThreadId,
            childDbPath,
            childHandle,
            releaseChildTurn1WirePrompt,
            watch,
          }) =>
            Effect.gen(function* () {
              const childRun2Created = yield* watch(
                (event) =>
                  event.type === "run.created" &&
                  event.threadId === childThreadId &&
                  event.payload.ordinal === 2,
              );
              const childRun2Running = yield* watch(
                (event) =>
                  event.type === "run.updated" &&
                  event.threadId === childThreadId &&
                  event.payload.ordinal === 2 &&
                  event.payload.status === "running",
              );
              yield* childHandle.sendUpdate({
                sessionUpdate: "tool_call_update",
                ...bgCommand,
                status: "completed",
                rawOutput: { output: "eval finished", exit_code: 0 },
              });
              yield* Fiber.join(childRun2Created);
              yield* worker.drain();
              yield* Fiber.join(childRun2Running);

              // Resumable EOF retry after reaching the model: user steer cancels retry cleanly
              // without any competing automatic `continue` prompt.
              writeSteps(childDbPath, [
                {
                  idx: 1,
                  type: STEP_SYSTEM_MESSAGE,
                  status: STATUS_DONE,
                  payload: Buffer.from("priority=MESSAGE_PRIORITY_HIGH wake"),
                },
                {
                  idx: 2,
                  type: STEP_PLANNER_RESPONSE,
                  status: STATUS_DONE,
                  payload: plannerPayload("Initial step"),
                },
                {
                  idx: 3,
                  type: STEP_ERROR_MESSAGE,
                  status: STATUS_DONE,
                  payload: EOF_RETRY_ATTEMPT_1,
                },
              ]);
              yield* childHandle.sendUpdate(usage);
              yield* TestClock.adjust("3 seconds");
              yield* TestClock.adjust("1 millis");
              const childRun2 = (yield* orchestrator.getThreadProjection(childThreadId)).runs.find(
                (run) => run.ordinal === 2,
              )!;
              assert.equal(childRun2.status, "running");

              // User sends a concurrent steer message while Run 2 is waiting on 503 native retry.
              const parentDelivered = yield* watch(
                (event) =>
                  event.type === "subagent.updated" &&
                  event.threadId === parentThreadId &&
                  event.payload.status === "completed",
              );
              yield* Deferred.succeed(releaseChildTurn1WirePrompt, undefined);
              yield* orchestrator.dispatch({
                type: "message.dispatch",
                commandId: CommandId.make("concurrent-user-steer"),
                threadId: childThreadId,
                messageId: MessageId.make("message:concurrent-user-steer"),
                text: "Skip retry details and summarize now",
                attachments: [],
                dispatchMode: { type: "steer_active", targetRunId: childRun2.id },
                createdBy: "user",
                creationSource: "web",
              });
              yield* worker.drain();
              const steeredText = yield* Deferred.await(steerReceived);
              assert.include(steeredText, "Skip retry details and summarize now");
              yield* TestClock.adjust("3 seconds");
              yield* Fiber.join(parentDelivered);
              yield* worker.drain();

              const parentFinal = yield* orchestrator.getThreadProjection(parentThreadId);
              assert.equal(parentFinal.subagents[0]!.status, "completed");
              assert.equal(parentFinal.subagents[0]!.result, "USER STEER ANSWERED CLEANLY");
              assert.equal(
                childHandle.prompts.length,
                2,
                "only the original turn prompt and the user steer should be sent (no competing continue)",
              );
            }),
        );
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)), Effect.scoped),
  );

  // Scenario 6 & Finding #10 (provenance):
  // Confirmed empty completion preserves legitimate fallback to Run 1's report with clean
  // provenance (`sourcePoint.runId === Run 2`, `sourcePoint.turnItemId === undefined`,
  // `basePoint.runId === Run 1`, `basePoint.turnItemId === Run 1's assistant item id`).
  it.effect(
    "preserves legitimate empty-wake fallback with non-overlapping sourcePoint/basePoint provenance",
    () =>
      Effect.gen(function* () {
        const { runWithHarness } = yield* setupDelegatedBackgroundChild({
          scenario: "agy-empty-wake-provenance",
        });
        yield* runWithHarness(
          ({
            orchestrator,
            worker,
            parentThreadId,
            childThreadId,
            childDbPath,
            childHandle,
            releaseChildTurn1WirePrompt,
            watch,
          }) =>
            Effect.gen(function* () {
              const childRun2Created = yield* watch(
                (event) =>
                  event.type === "run.created" &&
                  event.threadId === childThreadId &&
                  event.payload.ordinal === 2,
              );
              const parentDelivered = yield* watch(
                (event) =>
                  event.type === "subagent.updated" &&
                  event.threadId === parentThreadId &&
                  event.payload.status === "completed",
              );
              yield* childHandle.sendUpdate({
                sessionUpdate: "tool_call_update",
                ...bgCommand,
                status: "completed",
                rawOutput: { output: "ack", exit_code: 0 },
              });
              yield* Fiber.join(childRun2Created);
              yield* worker.drain();
              writeSteps(childDbPath, [
                {
                  idx: 1,
                  type: STEP_SYSTEM_MESSAGE,
                  status: STATUS_DONE,
                  payload: Buffer.from("priority=MESSAGE_PRIORITY_HIGH ack"),
                },
                {
                  idx: 2,
                  type: STEP_PLANNER_RESPONSE,
                  status: STATUS_DONE,
                  payload: plannerPayload(""),
                },
              ]);
              yield* childHandle.sendUpdate(usage);
              yield* Deferred.succeed(releaseChildTurn1WirePrompt, undefined);
              yield* TestClock.adjust("15 seconds");
              yield* TestClock.adjust("3 seconds");
              yield* Fiber.join(parentDelivered);
              yield* worker.drain();

              const parentFinal = yield* orchestrator.getThreadProjection(parentThreadId);
              assert.equal(parentFinal.subagents[0]!.status, "completed");
              assert.equal(
                parentFinal.subagents[0]!.result,
                "OLD PROGRESS: background command launched.",
              );
              const childFinal = yield* orchestrator.getThreadProjection(childThreadId);
              const run1 = childFinal.runs.find((run) => run.ordinal === 1)!;
              const run2 = childFinal.runs.find((run) => run.ordinal === 2)!;
              const run1AssistantItem = childFinal.turnItems.find(
                (item) => item.runId === run1.id && item.type === "assistant_message",
              );
              assert.isDefined(run1AssistantItem);
              const resultTransfer = childFinal.contextTransfers.find(
                (transfer) => transfer.type === "subagent_result",
              );
              assert.isDefined(resultTransfer);
              assert.equal(resultTransfer!.sourcePoint.runId, run2.id);
              assert.isUndefined(
                resultTransfer!.sourcePoint.turnItemId,
                "cross-run fallback must not attribute Run 1's turnItemId onto Run 2's sourcePoint",
              );
              assert.equal(resultTransfer!.basePoint?.runId, run1.id);
              assert.equal(resultTransfer!.basePoint?.turnItemId, run1AssistantItem!.id);
            }),
        );
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)), Effect.scoped),
  );

  // Finding #1 regression: `indeterminate/no_steps` in continuation must wait boundedly (10s)
  // and fail explicitly with `NATIVE_TURN_OUTCOME_UNCONFIRMED`, never pretending `completed`.
  it.effect(
    "fails explicitly instead of completing when a continuation has no native steps past the 10s bound",
    () =>
      Effect.gen(function* () {
        const { runWithHarness } = yield* setupDelegatedBackgroundChild({
          scenario: "agy-indeterminate-no-steps",
        });
        yield* runWithHarness(
          ({
            orchestrator,
            worker,
            parentThreadId,
            childThreadId,
            childHandle,
            releaseChildTurn1WirePrompt,
            deferredFinalizeSchedules,
            watch,
          }) =>
            Effect.gen(function* () {
              const childRun2Created = yield* watch(
                (event) =>
                  event.type === "run.created" &&
                  event.threadId === childThreadId &&
                  event.payload.ordinal === 2,
              );
              const childRun2Running = yield* watch(
                (event) =>
                  event.type === "run.updated" &&
                  event.threadId === childThreadId &&
                  event.payload.ordinal === 2 &&
                  event.payload.status === "running",
              );
              yield* childHandle.sendUpdate({
                sessionUpdate: "tool_call_update",
                ...bgCommand,
                status: "completed",
                rawOutput: { output: "done", exit_code: 0 },
              });
              yield* Fiber.join(childRun2Created);
              yield* worker.drain();
              yield* Fiber.join(childRun2Running);

              const parentFailed = yield* watch(
                (event) =>
                  event.type === "subagent.updated" &&
                  event.threadId === parentThreadId &&
                  event.payload.status === "failed",
              );
              // Send usage_update without writing any new native step after idx 0 -> `no_steps`.
              yield* Queue.clear(deferredFinalizeSchedules);
              yield* childHandle.sendUpdate(usage);
              yield* Queue.take(deferredFinalizeSchedules);
              yield* Deferred.succeed(releaseChildTurn1WirePrompt, undefined);
              yield* TestClock.adjust("3 seconds");
              // Polls every 2s until the 30s indeterminate bound expires and fails explicitly.
              for (let step = 0; step < 16; step += 1) {
                if (parentFailed.pollUnsafe() !== undefined) break;
                const next = yield* Effect.race(
                  Queue.take(deferredFinalizeSchedules).pipe(Effect.as("more" as const)),
                  Fiber.await(parentFailed).pipe(Effect.as("done" as const)),
                );
                if (next === "done") break;
                yield* TestClock.adjust("2 seconds");
              }
              yield* Fiber.join(parentFailed);
              yield* worker.drain();

              const parentFinal = yield* orchestrator.getThreadProjection(parentThreadId);
              assert.equal(parentFinal.subagents[0]!.status, "failed");
              assert.include(
                parentFinal.subagents[0]!.result ?? "",
                "did not record a confirmed completion",
              );
              assert.notInclude(parentFinal.subagents[0]!.result ?? "", "OLD PROGRESS");
            }),
        );
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)), Effect.scoped),
  );

  // Finding #9 + isolation verification:
  // Idle session (`active === null`, wire prompt finished, no running commands): inbox wake ALONE
  // blocks auto-settle; native 503 retry backoff ALONE blocks auto-settle; once native terminates,
  // auto-settle succeeds and releases cleanly (historical failures never pin idle sessions).
  it.effect(
    "independently blocks idle auto-settle on unread inbox or native 503 backoff, then releases after termination",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* checkpointWorkspace("agy-idle-probe-isolation");
        const profileDirectory = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-agy-idle-probe-",
        });
        const conversations = path.join(profileDirectory, "antigravity-acp", "conversations");
        yield* fs.makeDirectory(conversations, { recursive: true });
        const sessionId = "agy-idle-probe-session";
        const dbPath = path.join(conversations, `${sessionId}.db`);
        const threadId = ThreadId.make("thread:agy-idle-probe");
        const handles: Array<FakeSessionHandle> = [];
        const selfInvocation = yield* resolveSelfInvocation();

        const adapterLayer = Layer.effect(
          ProviderAdapterRegistry.ProviderAdapterRegistryV2,
          Effect.gen(function* () {
            const continuationRequests =
              yield* ProviderContinuationRequests.ProviderContinuationRequests;
            const adapter = yield* makeAntigravityAdapterV2({
              instanceId,
              profileDirectory,
              selfInvocation,
              continuationRequests,
              withProcess: (_stop, task) => task,
              defaultModel: Effect.succeed(modelSelection.model),
              makeRuntime: () =>
                makeFakeAcpRuntime({
                  sessionId,
                  onCreated: (handle) => handles.push(handle),
                  onPrompt: (handle) =>
                    Effect.gen(function* () {
                      yield* handle.sendUpdate({
                        sessionUpdate: "agent_message_chunk",
                        content: { type: "text", text: "Turn 1 completed." },
                      });
                      writeSteps(dbPath, [
                        {
                          idx: 0,
                          type: STEP_USER_INPUT,
                          status: STATUS_DONE,
                          payload: Buffer.from("Hello"),
                        },
                        {
                          idx: 1,
                          type: STEP_PLANNER_RESPONSE,
                          status: STATUS_DONE,
                          payload: plannerPayload("Turn 1 completed."),
                        },
                      ]);
                      yield* handle.sendUpdate(usage);
                      return { stopReason: "end_turn" as const };
                    }),
                }),
            });
            return {
              get: (requestedId) =>
                requestedId === instanceId
                  ? Effect.succeed(adapter)
                  : Effect.fail(
                      new ProviderAdapterRegistry.ProviderAdapterRegistryLookupError({
                        instanceId: requestedId,
                      }),
                    ),
              list: () => Effect.succeed([instanceId]),
            };
          }),
        ).pipe(
          Layer.provide(Layer.mergeAll(IdAllocator.layer, TestProviderHost.layer())),
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );

        const harnessLayer = ProviderReplayHarness.layerWithRegistry(
          { name: "agy-idle-probe-isolation" },
          adapterLayer,
          {
            runEffectWorker: false,
            settings: {
              providerInstances: {
                [instanceId]: {
                  driver: ProviderDriverKind.make("antigravity"),
                  enabled: true,
                  config: {},
                },
              },
            },
          },
        );

        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const watch = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
            orchestrator.streamDomainEvents.pipe(
              Stream.filter(predicate),
              Stream.take(1),
              Stream.runDrain,
              Effect.forkScoped({ startImmediately: true }),
            );
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create-thread-idle-probe"),
            threadId,
            projectId: ProjectId.make("project:idle-probe"),
            title: "Idle Probe",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
            createdBy: "user",
            creationSource: "web",
          });
          const run1Done = yield* watch(
            (event) =>
              event.type === "run.updated" &&
              event.threadId === threadId &&
              event.payload.ordinal === 1 &&
              event.payload.status === "completed",
          );
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("idle-probe-turn-1"),
            threadId,
            messageId: MessageId.make("msg:idle-probe-1"),
            text: "Hello",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          yield* Fiber.join(run1Done);
          yield* worker.drain();

          const handle = handles[0]!;
          assert.isDefined(handle);

          // 1. With NO active turn, NO open wire prompt, and NO running commands, an unread inbox
          // wake ALONE blocks auto-settle.
          const inboxDir = path.join(
            profileDirectory,
            "antigravity-acp",
            "brain",
            sessionId,
            ".system_generated",
            "messages",
          );
          yield* fs.makeDirectory(inboxDir, { recursive: true });
          yield* fs.writeFileString(
            path.join(inboxDir, "wake-only.json"),
            JSON.stringify({ id: "wake-only", priority: "MESSAGE_PRIORITY_HIGH" }),
          );
          const beforeInbox = yield* orchestrator.getThreadProjection(threadId);
          const blockedByInbox = yield* orchestrator
            .dispatch({
              type: "thread.auto-settle",
              commandId: CommandId.make("auto-settle-inbox-only"),
              threadId,
              snapshotAt: beforeInbox.thread.updatedAt,
            })
            .pipe(Effect.exit);
          assert.isTrue(Exit.isFailure(blockedByInbox));
          assert.equal(handle.closedCount(), 0);

          // 2. Mark inbox read; write a native 503 retry backoff AFTER the consumed cursor (idx > 1).
          // Even with `active === null`, the cursor-bounded native probe blocks auto-settle.
          yield* fs.writeFileString(
            path.join(inboxDir, "read.json"),
            JSON.stringify({ "wake-only": true }),
          );
          writeSteps(dbPath, [
            {
              idx: 2,
              type: STEP_SYSTEM_MESSAGE,
              status: STATUS_DONE,
              payload: Buffer.from("priority=MESSAGE_PRIORITY_HIGH wake"),
            },
            {
              idx: 3,
              type: STEP_PLANNER_RESPONSE,
              status: STATUS_ERROR,
              payload: Buffer.from("HTTP 503): unavailable"),
            },
            {
              idx: 4,
              type: STEP_ERROR_MESSAGE,
              status: STATUS_DONE,
              payload: HTTP_503_ATTEMPT_1,
            },
          ]);
          const beforeBackoff = yield* orchestrator.getThreadProjection(threadId);
          const blockedByBackoff = yield* orchestrator
            .dispatch({
              type: "thread.auto-settle",
              commandId: CommandId.make("auto-settle-native-backoff"),
              threadId,
              snapshotAt: beforeBackoff.thread.updatedAt,
            })
            .pipe(Effect.exit);
          assert.isTrue(Exit.isFailure(blockedByBackoff));
          assert.equal(handle.closedCount(), 0);

          // 3. Once native terminates (Agent execution terminated), auto-settle succeeds so
          // historical failures never permanently pin an idle session.
          writeSteps(dbPath, [
            {
              idx: 5,
              type: STEP_ERROR_MESSAGE,
              status: STATUS_DONE,
              payload: HTTP_503_TERMINATED,
            },
          ]);
          const beforeTerminate = yield* orchestrator.getThreadProjection(threadId);
          const settledAfterTerminate = yield* orchestrator
            .dispatch({
              type: "thread.auto-settle",
              commandId: CommandId.make("auto-settle-after-terminate"),
              threadId,
              snapshotAt: beforeTerminate.thread.updatedAt,
            })
            .pipe(Effect.exit);
          assert.isTrue(Exit.isSuccess(settledAfterTerminate));
        }).pipe(Effect.provide(harnessLayer), Effect.scoped);
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)), Effect.scoped),
  );

  // Findings #2A, #3, #4A:
  // Normal prompt returning `end_turn` during EOF backoff with a running background command must
  // NOT send a competing `continue`, must still arm `postSettleCommandHold`, and on 30m hold
  // expiry must verify the native 4-state outcome (failing explicitly when native terminated).
  it.effect(
    "keeps normal-prompt EOF backoff without competing continue and enforces native verdict on 30m hold expiry",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* checkpointWorkspace("agy-hold-expiry-native-verdict");
        const profileDirectory = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-agy-hold-expiry-",
        });
        const conversations = path.join(profileDirectory, "antigravity-acp", "conversations");
        yield* fs.makeDirectory(conversations, { recursive: true });
        const sessionId = "agy-hold-expiry-session";
        const dbPath = path.join(conversations, `${sessionId}.db`);
        const threadId = ThreadId.make("thread:agy-hold-expiry");
        const handles: Array<FakeSessionHandle> = [];
        const holdArmed = yield* Deferred.make<void>();
        const selfInvocation = yield* resolveSelfInvocation();

        const adapterLayer = Layer.effect(
          ProviderAdapterRegistry.ProviderAdapterRegistryV2,
          Effect.gen(function* () {
            const continuationRequests =
              yield* ProviderContinuationRequests.ProviderContinuationRequests;
            const adapter = yield* makeAntigravityAdapterV2({
              instanceId,
              profileDirectory,
              selfInvocation,
              continuationRequests,
              testHooks: {
                afterPromptSettledWithBackgroundWork: () =>
                  Deferred.succeed(holdArmed, undefined).pipe(Effect.asVoid),
              },
              withProcess: (_stop, task) => task,
              defaultModel: Effect.succeed(modelSelection.model),
              makeRuntime: () =>
                makeFakeAcpRuntime({
                  sessionId,
                  onCreated: (handle) => handles.push(handle),
                  onPrompt: (handle) =>
                    Effect.gen(function* () {
                      yield* handle.sendUpdate({
                        sessionUpdate: "tool_call",
                        ...bgCommand,
                        status: "in_progress",
                      });
                      writeSteps(dbPath, [
                        {
                          idx: 0,
                          type: STEP_USER_INPUT,
                          status: STATUS_DONE,
                          payload: Buffer.from("Run command"),
                        },
                        {
                          idx: 1,
                          type: STEP_PLANNER_RESPONSE,
                          status: STATUS_DONE,
                          payload: plannerPayload("Launched"),
                        },
                        {
                          idx: 2,
                          type: STEP_ERROR_MESSAGE,
                          status: STATUS_DONE,
                          payload: EOF_RETRY_ATTEMPT_1,
                        },
                      ]);
                      return { stopReason: "end_turn" as const };
                    }),
                }),
            });
            return {
              get: (requestedId) =>
                requestedId === instanceId
                  ? Effect.succeed(adapter)
                  : Effect.fail(
                      new ProviderAdapterRegistry.ProviderAdapterRegistryLookupError({
                        instanceId: requestedId,
                      }),
                    ),
              list: () => Effect.succeed([instanceId]),
            };
          }),
        ).pipe(
          Layer.provide(Layer.mergeAll(IdAllocator.layer, TestProviderHost.layer())),
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );

        const harnessLayer = ProviderReplayHarness.layerWithRegistry(
          { name: "agy-hold-expiry-native-verdict" },
          adapterLayer,
          {
            runEffectWorker: false,
            settings: {
              providerInstances: {
                [instanceId]: {
                  driver: ProviderDriverKind.make("antigravity"),
                  enabled: true,
                  config: {},
                },
              },
            },
          },
        );

        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const watch = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
            orchestrator.streamDomainEvents.pipe(
              Stream.filter(predicate),
              Stream.take(1),
              Stream.runDrain,
              Effect.forkScoped({ startImmediately: true }),
            );
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create-thread-hold"),
            threadId,
            projectId: ProjectId.make("project:hold"),
            title: "Hold Expiry",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
            createdBy: "user",
            creationSource: "web",
          });
          const runFailed = yield* watch(
            (event) =>
              event.type === "run.updated" &&
              event.threadId === threadId &&
              event.payload.ordinal === 1 &&
              event.payload.status === "failed",
          );
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("hold-turn-1"),
            threadId,
            messageId: MessageId.make("msg:hold-1"),
            text: "Run command",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          yield* Deferred.await(holdArmed);
          const handle = handles[0]!;
          assert.equal(
            handle.prompts.length,
            1,
            "normal prompt in EOF backoff must not issue a competing continue prompt",
          );
          assert.equal(
            (yield* orchestrator.getThreadProjection(threadId)).runs[0]!.status,
            "running",
          );

          // Native later terminates with 503 while background command never reports completion.
          // At 30m hold expiry, the unified verdict must fail explicitly rather than completing.
          writeSteps(dbPath, [
            {
              idx: 3,
              type: STEP_ERROR_MESSAGE,
              status: STATUS_DONE,
              payload: HTTP_503_TERMINATED,
            },
          ]);
          yield* TestClock.adjust("30 minutes");
          yield* Fiber.join(runFailed);
          yield* worker.drain();
          assert.equal(handle.prompts.length, 1);
          const finalProjection = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(finalProjection.runs[0]!.status, "failed");
          const errorItem = finalProjection.turnItems.find((item) => item.type === "error");
          assert.isDefined(errorItem);
          assert.include(
            errorItem?.type === "error" ? errorItem.failure.message : "",
            "service is currently unavailable",
          );
        }).pipe(Effect.provide(harnessLayer), Effect.scoped);
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)), Effect.scoped),
  );

  // Finding #4B:
  // `retireInactivePrompt` must inspect the native 4-state verdict BEFORE transport quarantine /
  // runtime restart: observable native progress (new RUNNING step) rearms cleanly without killing
  // the runtime; once stalled on the same step for another window, it tears down and fails.
  it.effect(
    "rearms inactivity watchdog before teardown when native DB shows new RUNNING progress, then fails when stalled",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* checkpointWorkspace("agy-inactivity-rearm-native");
        const profileDirectory = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-agy-inactivity-",
        });
        const conversations = path.join(profileDirectory, "antigravity-acp", "conversations");
        yield* fs.makeDirectory(conversations, { recursive: true });
        const sessionId = "agy-inactivity-session";
        const dbPath = path.join(conversations, `${sessionId}.db`);
        const threadId = ThreadId.make("thread:agy-inactivity");
        const handles: Array<FakeSessionHandle> = [];
        const promptStarted = yield* Deferred.make<void>();
        const inactivityChecks = yield* Queue.unbounded<"done" | "rearm" | "retired">();
        const selfInvocation = yield* resolveSelfInvocation();

        const adapterLayer = Layer.effect(
          ProviderAdapterRegistry.ProviderAdapterRegistryV2,
          Effect.gen(function* () {
            const continuationRequests =
              yield* ProviderContinuationRequests.ProviderContinuationRequests;
            const adapter = yield* makeAntigravityAdapterV2({
              instanceId,
              profileDirectory,
              selfInvocation,
              continuationRequests,
              testHooks: {
                onPromptInactivityCheck: (outcome) =>
                  Queue.offer(inactivityChecks, outcome).pipe(Effect.asVoid),
              },
              withProcess: (_stop, task) => task,
              defaultModel: Effect.succeed(modelSelection.model),
              makeRuntime: () =>
                makeFakeAcpRuntime({
                  sessionId,
                  onCreated: (handle) => handles.push(handle),
                  onPrompt: () =>
                    Effect.gen(function* () {
                      writeSteps(dbPath, [
                        {
                          idx: 0,
                          type: STEP_USER_INPUT,
                          status: STATUS_DONE,
                          payload: Buffer.from("Long native retry"),
                        },
                        {
                          idx: 1,
                          type: STEP_ERROR_MESSAGE,
                          status: STATUS_DONE,
                          payload: HTTP_503_ATTEMPT_1,
                        },
                        {
                          idx: 2,
                          type: STEP_PLANNER_RESPONSE,
                          status: STATUS_RUNNING,
                          payload: plannerPayload(""),
                        },
                      ]);
                      yield* Deferred.succeed(promptStarted, undefined);
                      return yield* Effect.never;
                    }),
                }),
            });
            return {
              get: (requestedId) =>
                requestedId === instanceId
                  ? Effect.succeed(adapter)
                  : Effect.fail(
                      new ProviderAdapterRegistry.ProviderAdapterRegistryLookupError({
                        instanceId: requestedId,
                      }),
                    ),
              list: () => Effect.succeed([instanceId]),
            };
          }),
        ).pipe(
          Layer.provide(Layer.mergeAll(IdAllocator.layer, TestProviderHost.layer())),
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );

        const harnessLayer = ProviderReplayHarness.layerWithRegistry(
          { name: "agy-inactivity-rearm-native" },
          adapterLayer,
          {
            runEffectWorker: false,
            settings: {
              providerInstances: {
                [instanceId]: {
                  driver: ProviderDriverKind.make("antigravity"),
                  enabled: true,
                  config: {},
                },
              },
            },
          },
        );

        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const watch = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
            orchestrator.streamDomainEvents.pipe(
              Stream.filter(predicate),
              Stream.take(1),
              Stream.runDrain,
              Effect.forkScoped({ startImmediately: true }),
            );
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create-thread-inactivity"),
            threadId,
            projectId: ProjectId.make("project:inactivity"),
            title: "Inactivity Rearm",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
            createdBy: "user",
            creationSource: "web",
          });
          const runFailed = yield* watch(
            (event) =>
              event.type === "run.updated" &&
              event.threadId === threadId &&
              event.payload.ordinal === 1 &&
              event.payload.status === "failed",
          );
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("inactivity-turn-1"),
            threadId,
            messageId: MessageId.make("msg:inactivity-1"),
            text: "Long native retry",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          yield* Deferred.await(promptStarted);

          const handle = handles[0]!;
          // First 15m tick: native DB shows new RUNNING step idx 2 -> rearms WITHOUT teardown.
          yield* TestClock.adjust("15 minutes");
          assert.equal(yield* Queue.take(inactivityChecks), "rearm");
          assert.equal(handle.closedCount(), 0);
          assert.equal(
            (yield* orchestrator.getThreadProjection(threadId)).runs[0]!.status,
            "running",
          );

          // Second 15m tick: step idx 2 has NOT progressed -> retires and fails with 503 error.
          yield* TestClock.adjust("15 minutes");
          assert.equal(yield* Queue.take(inactivityChecks), "retired");
          yield* Fiber.join(runFailed);
          yield* worker.drain();
          const finalProjection = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(finalProjection.runs[0]!.status, "failed");
          const errorItem = finalProjection.turnItems.find((item) => item.type === "error");
          assert.isDefined(errorItem);
          assert.include(
            errorItem?.type === "error" ? errorItem.failure.message : "",
            "service is currently unavailable",
          );
        }).pipe(Effect.provide(harnessLayer), Effect.scoped);
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)), Effect.scoped),
  );

  // Round 2 Finding #1 (45s explicit backoff) & Finding #3 (replyOpen 2m quiet limit timeout):
  // - Explicit 45s native backoff keeps the continuation open past 30s and succeeds at 46s.
  // - When `hasPendingReply` stays true past the 2m `replyOpen` quiet window, the run fails
  //   explicitly (`NATIVE_PENDING_REPLY_TIMEOUT`, never `completed`) and releases cleanly.
  it.effect(
    "honors explicit 45s backoff past 30s and fails explicitly when replyOpen quiet limit expires with pending inbox",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { runWithHarness } = yield* setupDelegatedBackgroundChild({
          scenario: "agy-45s-backoff-and-replyopen-timeout",
        });
        yield* runWithHarness(
          ({
            orchestrator,
            worker,
            parentThreadId,
            childThreadId,
            childSessionId,
            profileDirectory,
            childDbPath,
            childHandle,
            releaseChildTurn1WirePrompt,
            deferredFinalizeSchedules,
            watch,
          }) =>
            Effect.gen(function* () {
              const childRun2Created = yield* watch(
                (event) =>
                  event.type === "run.created" &&
                  event.threadId === childThreadId &&
                  event.payload.ordinal === 2,
              );
              const childRun2Running = yield* watch(
                (event) =>
                  event.type === "run.updated" &&
                  event.threadId === childThreadId &&
                  event.payload.ordinal === 2 &&
                  event.payload.status === "running",
              );
              yield* childHandle.sendUpdate({
                sessionUpdate: "tool_call_update",
                ...bgCommand,
                status: "completed",
                rawOutput: { output: "done", exit_code: 0 },
              });
              yield* Fiber.join(childRun2Created);
              yield* worker.drain();
              yield* Fiber.join(childRun2Running);

              // 1. Explicit 45s backoff (unrecognized error text) stays running past 30s (at 40s).
              writeSteps(childDbPath, [
                {
                  idx: 1,
                  type: STEP_SYSTEM_MESSAGE,
                  status: STATUS_DONE,
                  payload: Buffer.from("priority=MESSAGE_PRIORITY_HIGH wake"),
                },
                {
                  idx: 2,
                  type: STEP_ERROR_MESSAGE,
                  status: STATUS_DONE,
                  payload: Buffer.from(
                    "API error (attempt 1): upstream socket closed, retrying in 45s",
                  ),
                },
              ]);
              yield* Queue.clear(deferredFinalizeSchedules);
              yield* childHandle.sendUpdate(usage);
              yield* Queue.take(deferredFinalizeSchedules);
              yield* TestClock.adjust("3 seconds");
              for (let step = 0; step < 20; step += 1) {
                yield* Queue.take(deferredFinalizeSchedules);
                yield* TestClock.adjust("2 seconds");
              }
              // At 43s total (40s on step 2, past 30s default stall limit): STILL running!
              assert.equal(
                (yield* orchestrator.getThreadProjection(childThreadId)).runs.find(
                  (run) => run.ordinal === 2,
                )?.status,
                "running",
                "explicit 45s backoff must extend the retry stall limit past 30s",
              );

              // 2. Native completes planner step 3, BUT an unread high-priority inbox wake stays
              //    unconsumed past the 2-minute `replyOpen` quiet window -> MUST fail explicitly
              //    instead of completing while inbox is still pending, then release cleanly.
              const inboxDir = path.join(
                profileDirectory,
                "antigravity-acp",
                "brain",
                childSessionId,
                ".system_generated",
                "messages",
              );
              yield* fs.makeDirectory(inboxDir, { recursive: true });
              yield* fs.writeFileString(
                path.join(inboxDir, "stuck-wake.json"),
                JSON.stringify({ id: "stuck-wake", priority: "MESSAGE_PRIORITY_HIGH" }),
              );
              writeSteps(childDbPath, [
                {
                  idx: 3,
                  type: STEP_PLANNER_RESPONSE,
                  status: STATUS_DONE,
                  payload: plannerPayload("PARTIAL"),
                },
              ]);
              const parentFailed = yield* watch(
                (event) =>
                  event.type === "subagent.updated" &&
                  event.threadId === parentThreadId &&
                  event.payload.status === "failed",
              );
              const childDetached = yield* watch(
                (event) =>
                  event.type === "provider-session.detached" && event.threadId === childThreadId,
              );
              yield* Deferred.succeed(releaseChildTurn1WirePrompt, undefined);
              // Next 2s poll sees completed DB + pending inbox -> enters `replyOpen` (2 minutes).
              yield* Queue.take(deferredFinalizeSchedules);
              yield* TestClock.adjust("2 seconds");
              assert.equal(yield* Queue.take(deferredFinalizeSchedules), "2 minutes");
              // After 2m quiet limit with inbox STILL unread -> fails explicitly & releases session.
              yield* TestClock.adjust("2 minutes");
              yield* Fiber.join(parentFailed);
              yield* Fiber.join(childDetached);
              yield* worker.drain();

              const parentFinal = yield* orchestrator.getThreadProjection(parentThreadId);
              assert.equal(parentFinal.subagents[0]!.status, "failed");
              assert.include(parentFinal.subagents[0]!.result ?? "", "unanswered wake");
              const childFinal = yield* orchestrator.getThreadProjection(childThreadId);
              assert.isTrue(
                childFinal.providerSessions.every((session) => session.status === "stopped"),
                "child session must release cleanly after pending-reply timeout",
              );
            }),
        );
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)), Effect.scoped),
  );

  // Round 2 Finding #4:
  // A user steer arriving before the 30m post-settle hold expires invalidates the old hold timer
  // so the old timer cannot settle the newly steered prompt.
  it.effect("invalidates a stale 30m post-settle hold timer when a new user steer arrives", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cwd = yield* checkpointWorkspace("agy-hold-invalidated-by-steer");
      const profileDirectory = yield* fs.makeTempDirectoryScoped({
        prefix: "t3-agy-hold-steer-",
      });
      const conversations = path.join(profileDirectory, "antigravity-acp", "conversations");
      yield* fs.makeDirectory(conversations, { recursive: true });
      const sessionId = "agy-hold-steer-session";
      const dbPath = path.join(conversations, `${sessionId}.db`);
      const threadId = ThreadId.make("thread:agy-hold-steer");
      const holdArmed = yield* Deferred.make<void>();
      const steerStarted = yield* Deferred.make<void>();
      const releaseSteerPrompt = yield* Deferred.make<void>();
      const selfInvocation = yield* resolveSelfInvocation();

      const adapterLayer = Layer.effect(
        ProviderAdapterRegistry.ProviderAdapterRegistryV2,
        Effect.gen(function* () {
          const continuationRequests =
            yield* ProviderContinuationRequests.ProviderContinuationRequests;
          const adapter = yield* makeAntigravityAdapterV2({
            instanceId,
            profileDirectory,
            selfInvocation,
            continuationRequests,
            testHooks: {
              afterPromptSettledWithBackgroundWork: () =>
                Deferred.succeed(holdArmed, undefined).pipe(Effect.asVoid),
            },
            withProcess: (_stop, task) => task,
            defaultModel: Effect.succeed(modelSelection.model),
            makeRuntime: () =>
              makeFakeAcpRuntime({
                sessionId,
                onPrompt: (handle, _payload, promptIndex) =>
                  Effect.gen(function* () {
                    if (promptIndex === 1) {
                      yield* handle.sendUpdate({
                        sessionUpdate: "tool_call",
                        ...bgCommand,
                        status: "in_progress",
                      });
                      writeSteps(dbPath, [
                        {
                          idx: 0,
                          type: STEP_USER_INPUT,
                          status: STATUS_DONE,
                          payload: Buffer.from("Start bg command"),
                        },
                        {
                          idx: 1,
                          type: STEP_PLANNER_RESPONSE,
                          status: STATUS_DONE,
                          payload: plannerPayload("Started."),
                        },
                      ]);
                      yield* handle.sendUpdate(usage);
                      return { stopReason: "end_turn" as const };
                    }
                    // Steer prompt stays open while 30m passes; old hold timer must NOT settle it.
                    yield* Deferred.succeed(steerStarted, undefined);
                    yield* Deferred.await(releaseSteerPrompt);
                    writeSteps(dbPath, [
                      {
                        idx: 2,
                        type: STEP_USER_INPUT,
                        status: STATUS_DONE,
                        payload: Buffer.from("Steer while held"),
                      },
                      {
                        idx: 3,
                        type: STEP_PLANNER_RESPONSE,
                        status: STATUS_DONE,
                        payload: plannerPayload("STEER COMPLETED AFTER 30M"),
                      },
                    ]);
                    yield* handle.sendUpdate({
                      sessionUpdate: "tool_call_update",
                      ...bgCommand,
                      status: "completed",
                      rawOutput: { output: "done", exit_code: 0 },
                    });
                    yield* handle.sendUpdate({
                      sessionUpdate: "agent_message_chunk",
                      content: { type: "text", text: "STEER COMPLETED AFTER 30M" },
                    });
                    yield* handle.sendUpdate(usage);
                    return { stopReason: "end_turn" as const };
                  }),
              }),
          });
          return {
            get: (requestedId) =>
              requestedId === instanceId
                ? Effect.succeed(adapter)
                : Effect.fail(
                    new ProviderAdapterRegistry.ProviderAdapterRegistryLookupError({
                      instanceId: requestedId,
                    }),
                  ),
            list: () => Effect.succeed([instanceId]),
          };
        }),
      ).pipe(
        Layer.provide(Layer.mergeAll(IdAllocator.layer, TestProviderHost.layer())),
        Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      );

      const harnessLayer = ProviderReplayHarness.layerWithRegistry(
        { name: "agy-hold-invalidated-by-steer" },
        adapterLayer,
        {
          runEffectWorker: false,
          settings: {
            providerInstances: {
              [instanceId]: {
                driver: ProviderDriverKind.make("antigravity"),
                enabled: true,
                config: {},
              },
            },
          },
        },
      );

      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const watch = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
          orchestrator.streamDomainEvents.pipe(
            Stream.filter(predicate),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped({ startImmediately: true }),
          );
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create-thread-hold-steer"),
          threadId,
          projectId: ProjectId.make("project:hold-steer"),
          title: "Hold Steer",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
          createdBy: "user",
          creationSource: "web",
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("hold-steer-turn-1"),
          threadId,
          messageId: MessageId.make("msg:hold-steer-1"),
          text: "Start bg command",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        yield* worker.drain();
        yield* Deferred.await(holdArmed);
        const run1 = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
        assert.equal(run1.status, "running");

        // Advance 29m (1m shy of hold expiry), then steer the active run.
        yield* TestClock.adjust("29 minutes");
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("hold-steer-message"),
          threadId,
          messageId: MessageId.make("msg:hold-steer-2"),
          text: "Steer while held",
          attachments: [],
          dispatchMode: { type: "steer_active", targetRunId: run1.id },
          createdBy: "user",
          creationSource: "web",
        });
        yield* worker.drain();
        yield* Deferred.await(steerStarted);

        // Cross the original 30m hold deadline: old hold timer MUST NOT settle the steered run.
        yield* TestClock.adjust("2 minutes");
        assert.equal(
          (yield* orchestrator.getThreadProjection(threadId)).runs[0]!.status,
          "running",
          "stale 30m hold timer must be invalidated by a new steer",
        );

        // Now release the steer and verify it completes cleanly with its own reply.
        const runCompleted = yield* watch(
          (event) =>
            event.type === "run.updated" &&
            event.threadId === threadId &&
            event.payload.id === run1.id &&
            event.payload.status === "completed",
        );
        yield* Deferred.succeed(releaseSteerPrompt, undefined);
        yield* TestClock.adjust("3 seconds");
        yield* Fiber.join(runCompleted);
        yield* worker.drain();
        const finalProjection = yield* orchestrator.getThreadProjection(threadId);
        assert.isTrue(
          finalProjection.messages.some((message) =>
            message.text.includes("STEER COMPLETED AFTER 30M"),
          ),
        );
      }).pipe(Effect.provide(harnessLayer), Effect.scoped);
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)), Effect.scoped),
  );

  // Round 3 P1 #1:
  // During native recovery (2s polling), an assistant chunk sets `replyOpen = true`. When the DB
  // completes while an unread inbox wake is still queued, T3 must wait the full 2m quiet window
  // (NOT fail immediately at 2s) and complete cleanly if the wake is answered in time.
  it.effect(
    "waits the full 2m quiet window (never fails at 2s) when replyOpen is set during native recovery",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* checkpointWorkspace("agy-r3-p1-reply-open-recovery");
        const profileDirectory = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-agy-r3-p1-reply-open-",
        });
        const conversations = path.join(profileDirectory, "antigravity-acp", "conversations");
        const messagesDir = path.join(
          profileDirectory,
          "antigravity-acp",
          "brain",
          "agy-r3-p1-session",
          ".system_generated",
          "messages",
        );
        yield* fs.makeDirectory(conversations, { recursive: true });
        yield* fs.makeDirectory(messagesDir, { recursive: true });
        const sessionId = "agy-r3-p1-session";
        const dbPath = path.join(conversations, `${sessionId}.db`);
        const threadId = ThreadId.make("thread:agy-r3-p1-reply-open");
        const deferredFinalizeSchedules = yield* Queue.unbounded<Duration.Input>();
        const promptSettled = yield* Deferred.make<void>();
        const handles: Array<FakeSessionHandle> = [];
        const selfInvocation = yield* resolveSelfInvocation();

        const adapterLayer = Layer.effect(
          ProviderAdapterRegistry.ProviderAdapterRegistryV2,
          Effect.gen(function* () {
            const continuationRequests =
              yield* ProviderContinuationRequests.ProviderContinuationRequests;
            const adapter = yield* makeAntigravityAdapterV2({
              instanceId,
              profileDirectory,
              selfInvocation,
              continuationRequests,
              testHooks: {
                afterPromptSettledWithBackgroundWork: () =>
                  Deferred.succeed(promptSettled, undefined).pipe(Effect.asVoid),
                onDeferredFinalizeScheduled: (delay) =>
                  Queue.offer(deferredFinalizeSchedules, delay).pipe(Effect.asVoid),
              },
              withProcess: (_stop, task) => task,
              defaultModel: Effect.succeed(modelSelection.model),
              makeRuntime: () =>
                makeFakeAcpRuntime({
                  sessionId,
                  onCreated: (handle) => handles.push(handle),
                  onPrompt: (handle) =>
                    Effect.gen(function* () {
                      yield* handle.sendUpdate({
                        sessionUpdate: "tool_call",
                        ...bgCommand,
                        status: "in_progress",
                      });
                      writeSteps(dbPath, [
                        {
                          idx: 0,
                          type: STEP_USER_INPUT,
                          status: STATUS_DONE,
                          payload: Buffer.from("Run command"),
                        },
                        {
                          idx: 1,
                          type: STEP_ERROR_MESSAGE,
                          status: STATUS_DONE,
                          payload: Buffer.from(
                            'API error (attempt 1): request failed: Post "https://example.invalid/stream": EOF, retrying in 4s',
                          ),
                        },
                      ]);
                      return { stopReason: "end_turn" as const };
                    }),
                }),
            });
            return {
              get: (requestedId) =>
                requestedId === instanceId
                  ? Effect.succeed(adapter)
                  : Effect.fail(
                      new ProviderAdapterRegistry.ProviderAdapterRegistryLookupError({
                        instanceId: requestedId,
                      }),
                    ),
              list: () => Effect.succeed([instanceId]),
            };
          }),
        ).pipe(
          Layer.provide(Layer.mergeAll(IdAllocator.layer, TestProviderHost.layer())),
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );

        const harnessLayer = ProviderReplayHarness.layerWithRegistry(
          { name: "agy-r3-p1-reply-open" },
          adapterLayer,
          {
            runEffectWorker: false,
            settings: {
              providerInstances: {
                [instanceId]: {
                  driver: ProviderDriverKind.make("antigravity"),
                  enabled: true,
                  config: {},
                },
              },
            },
          },
        );

        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const watch = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
            orchestrator.streamDomainEvents.pipe(
              Stream.filter(predicate),
              Stream.take(1),
              Stream.runDrain,
              Effect.forkScoped({ startImmediately: true }),
            );
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create-r3-p1-thread"),
            threadId,
            projectId: ProjectId.make("project:r3-p1"),
            title: "R3 P1 ReplyOpen",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
            createdBy: "user",
            creationSource: "web",
          });
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("r3-p1-turn-1"),
            threadId,
            messageId: MessageId.make("msg:r3-p1-1"),
            text: "Run command",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          yield* Deferred.await(promptSettled);
          const handle = handles[0]!;
          const run1 = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
          assert.equal(run1.status, "running");

          // Command finishes; nativeRecoveryInProgress is true -> 2s poll armed.
          yield* handle.sendUpdate({
            sessionUpdate: "tool_call_update",
            ...bgCommand,
            status: "completed",
            rawOutput: { output: "ok", exit_code: 0 },
          });
          assert.equal(yield* Queue.take(deferredFinalizeSchedules), "2000 millis");

          // During recovery, an assistant chunk arrives (sets replyOpen = true) while an unread
          // high-priority wake is queued, and the DB finishes step 2.
          yield* fs.writeFileString(
            path.join(messagesDir, "wake-2.json"),
            JSON.stringify({ id: "wake-2", priority: "MESSAGE_PRIORITY_HIGH" }),
          );
          yield* handle.sendUpdate({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Partial recovery chunk." },
          });
          // During native retrying, assistant chunks keep the already-armed 2s timer intact
          // instead of deferring the retry poll.
          writeSteps(dbPath, [
            {
              idx: 2,
              type: STEP_PLANNER_RESPONSE,
              status: STATUS_DONE,
              payload: plannerPayload("Partial recovery chunk."),
            },
          ]);

          // Advance 2s: MUST NOT fail at 2s; must schedule the full 2-minute quiet window.
          yield* TestClock.adjust("2 seconds");
          assert.equal(yield* Queue.take(deferredFinalizeSchedules), "2 minutes");
          assert.equal(
            (yield* orchestrator.getThreadProjection(threadId)).runs[0]!.status,
            "running",
            "must wait the full 2m quiet window rather than failing at 2s",
          );

          // Advance 30s, consume the wake, emit final reply, and verify clean completion.
          yield* TestClock.adjust("30 seconds");
          yield* fs.writeFileString(
            path.join(messagesDir, "read.json"),
            JSON.stringify({ "wake-2": true }),
          );
          writeSteps(dbPath, [
            {
              idx: 3,
              type: STEP_PLANNER_RESPONSE,
              status: STATUS_DONE,
              payload: plannerPayload("FINAL RECOVERY ANSWER"),
            },
          ]);
          const runCompleted = yield* watch(
            (event) =>
              event.type === "run.updated" &&
              event.threadId === threadId &&
              event.payload.id === run1.id &&
              event.payload.status === "completed",
          );
          yield* handle.sendUpdate({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: " FINAL RECOVERY ANSWER" },
          });
          yield* handle.sendUpdate(usage);
          yield* TestClock.adjust("3 seconds");
          yield* Fiber.join(runCompleted);
          yield* worker.drain();
          assert.equal(
            (yield* orchestrator.getThreadProjection(threadId)).runs[0]!.status,
            "completed",
          );
        }).pipe(Effect.provide(harnessLayer), Effect.scoped);
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)), Effect.scoped),
  );

  // Round 3 P1 #2:
  // Both 30m post-settle hold expiry AND prompt inactivity retirement must check pending inbox
  // wakes before declaring completed, failing explicitly with NATIVE_PENDING_REPLY_TIMEOUT if the
  // wake remains unanswered.
  it.effect(
    "blocks premature completion on 30m hold expiry and inactivity retirement when an inbox wake is pending",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* checkpointWorkspace("agy-r3-p2-pending-reply-hold-inactivity");
        const profileDirectory = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-agy-r3-p2-pending-",
        });
        const conversations = path.join(profileDirectory, "antigravity-acp", "conversations");
        const sessionId = "agy-r3-p2-session";
        const messagesDir = path.join(
          profileDirectory,
          "antigravity-acp",
          "brain",
          sessionId,
          ".system_generated",
          "messages",
        );
        yield* fs.makeDirectory(conversations, { recursive: true });
        yield* fs.makeDirectory(messagesDir, { recursive: true });
        const dbPath = path.join(conversations, `${sessionId}.db`);
        const threadId = ThreadId.make("thread:agy-r3-p2-pending");
        const holdArmed = yield* Deferred.make<void>();
        const holdPolls = yield* Queue.unbounded<void>();
        const prompt2Started = yield* Deferred.make<void>();
        const inactivityChecks = yield* Queue.unbounded<"done" | "rearm" | "retired">();
        let promptTurn = 0;
        const selfInvocation = yield* resolveSelfInvocation();

        const adapterLayer = Layer.effect(
          ProviderAdapterRegistry.ProviderAdapterRegistryV2,
          Effect.gen(function* () {
            const continuationRequests =
              yield* ProviderContinuationRequests.ProviderContinuationRequests;
            const adapter = yield* makeAntigravityAdapterV2({
              instanceId,
              profileDirectory,
              selfInvocation,
              continuationRequests,
              testHooks: {
                afterPromptSettledWithBackgroundWork: () =>
                  Deferred.succeed(holdArmed, undefined).pipe(Effect.asVoid),
                onPostSettleHoldPoll: () => Queue.offer(holdPolls, undefined).pipe(Effect.asVoid),
                onPromptInactivityCheck: (outcome) =>
                  Queue.offer(inactivityChecks, outcome).pipe(Effect.asVoid),
              },
              withProcess: (_stop, task) => task,
              defaultModel: Effect.succeed(modelSelection.model),
              makeRuntime: () =>
                makeFakeAcpRuntime({
                  sessionId,
                  onPrompt: (handle) =>
                    Effect.gen(function* () {
                      const turn = ++promptTurn;
                      if (turn === 1) {
                        // Scenario A: 30m hold expiry with DONE planner + unread inbox wake.
                        yield* handle.sendUpdate({
                          sessionUpdate: "tool_call",
                          ...bgCommand,
                          status: "in_progress",
                        });
                        writeSteps(dbPath, [
                          {
                            idx: 0,
                            type: STEP_USER_INPUT,
                            status: STATUS_DONE,
                            payload: Buffer.from("Run long command"),
                          },
                          {
                            idx: 1,
                            type: STEP_PLANNER_RESPONSE,
                            status: STATUS_DONE,
                            payload: plannerPayload("Started."),
                          },
                        ]);
                        yield* handle.sendUpdate(usage);
                        return { stopReason: "end_turn" as const };
                      }
                      // Scenario B: open silent prompt hits 15m inactivity with DONE planner +
                      // unread inbox wake. Must rearm once and then fail (never complete).
                      writeSteps(dbPath, [
                        {
                          idx: 2,
                          type: STEP_USER_INPUT,
                          status: STATUS_DONE,
                          payload: Buffer.from("Silent turn"),
                        },
                        {
                          idx: 3,
                          type: STEP_PLANNER_RESPONSE,
                          status: STATUS_DONE,
                          payload: plannerPayload("Done before wake."),
                        },
                      ]);
                      yield* Deferred.succeed(prompt2Started, undefined);
                      return yield* Effect.never;
                    }),
                }),
            });
            return {
              get: (requestedId) =>
                requestedId === instanceId
                  ? Effect.succeed(adapter)
                  : Effect.fail(
                      new ProviderAdapterRegistry.ProviderAdapterRegistryLookupError({
                        instanceId: requestedId,
                      }),
                    ),
              list: () => Effect.succeed([instanceId]),
            };
          }),
        ).pipe(
          Layer.provide(Layer.mergeAll(IdAllocator.layer, TestProviderHost.layer())),
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );

        const harnessLayer = ProviderReplayHarness.layerWithRegistry(
          { name: "agy-r3-p2-pending" },
          adapterLayer,
          {
            runEffectWorker: false,
            settings: {
              providerInstances: {
                [instanceId]: {
                  driver: ProviderDriverKind.make("antigravity"),
                  enabled: true,
                  config: {},
                },
              },
            },
          },
        );

        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const watch = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
            orchestrator.streamDomainEvents.pipe(
              Stream.filter(predicate),
              Stream.take(1),
              Stream.runDrain,
              Effect.forkScoped({ startImmediately: true }),
            );
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create-r3-p2-thread"),
            threadId,
            projectId: ProjectId.make("project:r3-p2"),
            title: "R3 P2 Hold & Inactivity Pending Reply",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
            createdBy: "user",
            creationSource: "web",
          });
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("r3-p2-turn-1"),
            threadId,
            messageId: MessageId.make("msg:r3-p2-1"),
            text: "Run long command",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          yield* Deferred.await(holdArmed);
          const run1 = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;

          // Queue an unread high-priority inbox wake before the 30m hold expires.
          yield* fs.writeFileString(
            path.join(messagesDir, "wake-hold.json"),
            JSON.stringify({ id: "wake-hold", priority: "MESSAGE_PRIORITY_HIGH" }),
          );
          const run1Failed = yield* watch(
            (event) =>
              event.type === "run.updated" &&
              event.threadId === threadId &&
              event.payload.id === run1.id &&
              event.payload.status === "failed",
          );
          yield* TestClock.adjust("30 minutes");
          yield* Queue.take(holdPolls);
          // Must NOT settle completed at 30m while unread wake exists.
          assert.equal(
            (yield* orchestrator.getThreadProjection(threadId)).runs[0]!.status,
            "running",
            "30m hold expiry must not settle completed while an unread inbox wake is pending",
          );
          // After the 2m pending-reply quiet window (60 x 2s polls), fails explicitly.
          for (let tick = 0; tick < 59; tick += 1) {
            yield* TestClock.adjust("2 seconds");
            yield* Queue.take(holdPolls);
          }
          yield* TestClock.adjust("2 seconds");
          yield* Fiber.join(run1Failed);
          yield* worker.drain();
          const afterRun1 = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(afterRun1.runs[0]!.status, "failed");
          const run1Error = afterRun1.turnItems.find(
            (item) => item.runId === run1.id && item.type === "error",
          );
          assert.equal(
            run1Error?.type === "error" ? run1Error.failure.code : undefined,
            "NATIVE_PENDING_REPLY_TIMEOUT",
          );

          // Scenario B: inactivity retirement with DONE planner + unread inbox wake.
          yield* Queue.clear(inactivityChecks);
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("r3-p2-turn-2"),
            threadId,
            messageId: MessageId.make("msg:r3-p2-2"),
            text: "Silent turn",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          yield* Deferred.await(prompt2Started);
          const run2 = (yield* orchestrator.getThreadProjection(threadId)).runs[1]!;
          const run2Failed = yield* watch(
            (event) =>
              event.type === "run.updated" &&
              event.threadId === threadId &&
              event.payload.id === run2.id &&
              event.payload.status === "failed",
          );

          // First 15m inactivity check sees DONE + unread inbox -> rearms once (never completes).
          yield* TestClock.adjust("15 minutes");
          assert.equal(yield* Queue.take(inactivityChecks), "rearm");
          assert.equal(
            (yield* orchestrator.getThreadProjection(threadId)).runs[1]!.status,
            "running",
          );

          // Second 15m inactivity check with inbox STILL unread -> fails with NATIVE_PENDING_REPLY_TIMEOUT.
          yield* TestClock.adjust("15 minutes");
          assert.equal(yield* Queue.take(inactivityChecks), "retired");
          yield* Fiber.join(run2Failed);
          yield* worker.drain();
          const afterRun2 = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(afterRun2.runs[1]!.status, "failed");
          const run2Error = afterRun2.turnItems.find(
            (item) => item.runId === run2.id && item.type === "error",
          );
          assert.equal(
            run2Error?.type === "error" ? run2Error.failure.code : undefined,
            "NATIVE_PENDING_REPLY_TIMEOUT",
          );
        }).pipe(Effect.provide(harnessLayer), Effect.scoped);
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)), Effect.scoped),
  );

  // Round 3 P1 #3:
  // Alternating the same stuck retrying step with transient SQLite EXCLUSIVE locks must NOT reset
  // deadlines or poll indefinitely; it must fail deterministically within the bounded wait.
  it.effect(
    "terminates deterministically when stuck retrying step alternates with transient DB locks",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* checkpointWorkspace("agy-r3-p3-alternating-lock");
        const profileDirectory = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-agy-r3-p3-alt-",
        });
        const conversations = path.join(profileDirectory, "antigravity-acp", "conversations");
        yield* fs.makeDirectory(conversations, { recursive: true });
        const sessionId = "agy-r3-p3-session";
        const dbPath = path.join(conversations, `${sessionId}.db`);
        const threadId = ThreadId.make("thread:agy-r3-p3-alt");
        const deferredFinalizeSchedules = yield* Queue.unbounded<Duration.Input>();
        const promptSettled = yield* Deferred.make<void>();
        const handles: Array<FakeSessionHandle> = [];
        const selfInvocation = yield* resolveSelfInvocation();

        const adapterLayer = Layer.effect(
          ProviderAdapterRegistry.ProviderAdapterRegistryV2,
          Effect.gen(function* () {
            const continuationRequests =
              yield* ProviderContinuationRequests.ProviderContinuationRequests;
            const adapter = yield* makeAntigravityAdapterV2({
              instanceId,
              profileDirectory,
              selfInvocation,
              continuationRequests,
              testHooks: {
                afterPromptSettledWithBackgroundWork: () =>
                  Deferred.succeed(promptSettled, undefined).pipe(Effect.asVoid),
                onDeferredFinalizeScheduled: (delay) =>
                  Queue.offer(deferredFinalizeSchedules, delay).pipe(Effect.asVoid),
              },
              withProcess: (_stop, task) => task,
              defaultModel: Effect.succeed(modelSelection.model),
              makeRuntime: () =>
                makeFakeAcpRuntime({
                  sessionId,
                  onCreated: (handle) => handles.push(handle),
                  onPrompt: (handle) =>
                    Effect.gen(function* () {
                      yield* handle.sendUpdate({
                        sessionUpdate: "tool_call",
                        ...bgCommand,
                        status: "in_progress",
                      });
                      writeSteps(dbPath, [
                        {
                          idx: 0,
                          type: STEP_USER_INPUT,
                          status: STATUS_DONE,
                          payload: Buffer.from("Start"),
                        },
                        {
                          idx: 1,
                          type: STEP_PLANNER_RESPONSE,
                          status: STATUS_DONE,
                          payload: plannerPayload("Started."),
                        },
                      ]);
                      yield* handle.sendUpdate(usage);
                      return { stopReason: "end_turn" as const };
                    }),
                }),
            });
            return {
              get: (requestedId) =>
                requestedId === instanceId
                  ? Effect.succeed(adapter)
                  : Effect.fail(
                      new ProviderAdapterRegistry.ProviderAdapterRegistryLookupError({
                        instanceId: requestedId,
                      }),
                    ),
              list: () => Effect.succeed([instanceId]),
            };
          }),
        ).pipe(
          Layer.provide(Layer.mergeAll(IdAllocator.layer, TestProviderHost.layer())),
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );

        const harnessLayer = ProviderReplayHarness.layerWithRegistry(
          { name: "agy-r3-p3-alt" },
          adapterLayer,
          {
            runEffectWorker: false,
            settings: {
              providerInstances: {
                [instanceId]: {
                  driver: ProviderDriverKind.make("antigravity"),
                  enabled: true,
                  config: {},
                },
              },
            },
          },
        );

        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const watch = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
            orchestrator.streamDomainEvents.pipe(
              Stream.filter(predicate),
              Stream.take(1),
              Stream.runDrain,
              Effect.forkScoped({ startImmediately: true }),
            );
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create-r3-p3-thread"),
            threadId,
            projectId: ProjectId.make("project:r3-p3"),
            title: "R3 P3 Alternating Lock",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
            createdBy: "user",
            creationSource: "web",
          });
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("r3-p3-turn-1"),
            threadId,
            messageId: MessageId.make("msg:r3-p3-1"),
            text: "Start",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          yield* Deferred.await(promptSettled);
          const handle = handles[0]!;
          const run1 = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;

          // Write a stuck retrying step (idx 2) and finish the background command.
          writeSteps(dbPath, [
            {
              idx: 2,
              type: STEP_ERROR_MESSAGE,
              status: STATUS_DONE,
              payload: Buffer.from(
                'API error (attempt 1): request failed: Post "https://example.invalid/stream": EOF, retrying in 4s',
              ),
            },
          ]);
          yield* Queue.clear(deferredFinalizeSchedules);
          yield* handle.sendUpdate({
            sessionUpdate: "tool_call_update",
            ...bgCommand,
            status: "completed",
            rawOutput: { output: "ok", exit_code: 0 },
          });
          yield* Queue.clear(deferredFinalizeSchedules);
          yield* handle.sendUpdate(usage);
          assert.equal(yield* Queue.take(deferredFinalizeSchedules), "3000 millis");

          const runFailed = yield* watch(
            (event) =>
              event.type === "run.updated" &&
              event.threadId === threadId &&
              event.payload.id === run1.id &&
              event.payload.status === "failed",
          );
          // First poll at 3s observes retrying (idx 2).
          yield* TestClock.adjust("3 seconds");
          assert.equal(yield* Queue.take(deferredFinalizeSchedules), "2000 millis");

          // Alternate EXCLUSIVE lock (unreadable) and unlocked (same retrying idx 2) every 2s.
          // Must fail deterministically well before 40s (never poll forever).
          const locker = new NodeSqlite.DatabaseSync(dbPath);
          let locked = false;
          try {
            let polls = 0;
            while (polls < 36) {
              polls += 1;
              if (polls % 2 === 1) {
                locker.exec("BEGIN EXCLUSIVE");
                locked = true;
              } else if (locked) {
                locker.exec("COMMIT");
                locked = false;
              }
              yield* TestClock.adjust("2 seconds");
              const pollOutcome = yield* Effect.race(
                Queue.take(deferredFinalizeSchedules).pipe(Effect.as("continued" as const)),
                Fiber.await(runFailed).pipe(Effect.as("failed" as const)),
              );
              if (pollOutcome === "failed") break;
            }
            assert.isBelow(
              polls,
              36,
              "alternating retrying/unreadable must terminate deterministically within bound",
            );
          } finally {
            if (locked) locker.exec("COMMIT");
            locker.close();
          }
          yield* Fiber.join(runFailed);
          yield* worker.drain();
          assert.equal(
            (yield* orchestrator.getThreadProjection(threadId)).runs[0]!.status,
            "failed",
          );
        }).pipe(Effect.provide(harnessLayer), Effect.scoped);
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)), Effect.scoped),
  );

  // Round 3 P1 #4:
  // After an EOF retry stall times out on step idx 2 (setting runtimeRestartRequired), the idle
  // probe must NOT permanently pin the session for retired step 2, yet MUST still return true if
  // the live native process starts a NEW step (idx 3 RUNNING) or receives a NEW unread inbox wake.
  it.effect(
    "releases retired stalled step on idle probe while still protecting new native steps and new inbox wakes",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* checkpointWorkspace("agy-r3-p4-retired-vs-new-work");
        const profileDirectory = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-agy-r3-p4-",
        });
        const conversations = path.join(profileDirectory, "antigravity-acp", "conversations");
        const sessionId = "agy-r3-p4-session";
        const messagesDir = path.join(
          profileDirectory,
          "antigravity-acp",
          "brain",
          sessionId,
          ".system_generated",
          "messages",
        );
        yield* fs.makeDirectory(conversations, { recursive: true });
        yield* fs.makeDirectory(messagesDir, { recursive: true });
        const dbPath = path.join(conversations, `${sessionId}.db`);
        const threadId = ThreadId.make("thread:agy-r3-p4");
        const deferredFinalizeSchedules = yield* Queue.unbounded<Duration.Input>();
        const promptSettled = yield* Deferred.make<void>();
        const handles: Array<FakeSessionHandle> = [];
        const selfInvocation = yield* resolveSelfInvocation();

        const adapterLayer = Layer.effect(
          ProviderAdapterRegistry.ProviderAdapterRegistryV2,
          Effect.gen(function* () {
            const continuationRequests =
              yield* ProviderContinuationRequests.ProviderContinuationRequests;
            const adapter = yield* makeAntigravityAdapterV2({
              instanceId,
              profileDirectory,
              selfInvocation,
              continuationRequests,
              testHooks: {
                afterPromptSettledWithBackgroundWork: () =>
                  Deferred.succeed(promptSettled, undefined).pipe(Effect.asVoid),
                onDeferredFinalizeScheduled: (delay) =>
                  Queue.offer(deferredFinalizeSchedules, delay).pipe(Effect.asVoid),
              },
              withProcess: (_stop, task) => task,
              defaultModel: Effect.succeed(modelSelection.model),
              makeRuntime: () =>
                makeFakeAcpRuntime({
                  sessionId,
                  onCreated: (handle) => handles.push(handle),
                  onPrompt: (handle) =>
                    Effect.gen(function* () {
                      yield* handle.sendUpdate({
                        sessionUpdate: "tool_call",
                        ...bgCommand,
                        status: "in_progress",
                      });
                      writeSteps(dbPath, [
                        {
                          idx: 0,
                          type: STEP_USER_INPUT,
                          status: STATUS_DONE,
                          payload: Buffer.from("Start"),
                        },
                        {
                          idx: 1,
                          type: STEP_PLANNER_RESPONSE,
                          status: STATUS_DONE,
                          payload: plannerPayload("Started."),
                        },
                      ]);
                      yield* handle.sendUpdate(usage);
                      return { stopReason: "end_turn" as const };
                    }),
                }),
            });
            return {
              get: (requestedId) =>
                requestedId === instanceId
                  ? Effect.succeed(adapter)
                  : Effect.fail(
                      new ProviderAdapterRegistry.ProviderAdapterRegistryLookupError({
                        instanceId: requestedId,
                      }),
                    ),
              list: () => Effect.succeed([instanceId]),
            };
          }),
        ).pipe(
          Layer.provide(Layer.mergeAll(IdAllocator.layer, TestProviderHost.layer())),
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );

        const harnessLayer = ProviderReplayHarness.layerWithRegistry(
          { name: "agy-r3-p4" },
          adapterLayer,
          {
            runEffectWorker: false,
            settings: {
              providerInstances: {
                [instanceId]: {
                  driver: ProviderDriverKind.make("antigravity"),
                  enabled: true,
                  config: {},
                },
              },
            },
          },
        );

        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const sessionManager = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const watch = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
            orchestrator.streamDomainEvents.pipe(
              Stream.filter(predicate),
              Stream.take(1),
              Stream.runDrain,
              Effect.forkScoped({ startImmediately: true }),
            );
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create-r3-p4-thread"),
            threadId,
            projectId: ProjectId.make("project:r3-p4"),
            title: "R3 P4 Retired vs New Work",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
            createdBy: "user",
            creationSource: "web",
          });
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("r3-p4-turn-1"),
            threadId,
            messageId: MessageId.make("msg:r3-p4-1"),
            text: "Start",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          yield* Deferred.await(promptSettled);
          const handle = handles[0]!;
          const run1 = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;

          // Step 2 enters EOF retry and stalls past 30s -> run fails and marks step 2 retired.
          writeSteps(dbPath, [
            {
              idx: 2,
              type: STEP_ERROR_MESSAGE,
              status: STATUS_DONE,
              payload: Buffer.from(
                'API error (attempt 1): request failed: Post "https://example.invalid/stream": EOF',
              ),
            },
          ]);
          yield* Queue.clear(deferredFinalizeSchedules);
          yield* handle.sendUpdate({
            sessionUpdate: "tool_call_update",
            ...bgCommand,
            status: "completed",
            rawOutput: { output: "ok", exit_code: 0 },
          });
          yield* Queue.clear(deferredFinalizeSchedules);
          yield* handle.sendUpdate(usage);
          assert.equal(yield* Queue.take(deferredFinalizeSchedules), "3000 millis");
          const runFailed = yield* watch(
            (event) =>
              event.type === "run.updated" &&
              event.threadId === threadId &&
              event.payload.id === run1.id &&
              event.payload.status === "failed",
          );
          yield* TestClock.adjust("3 seconds");
          assert.equal(yield* Queue.take(deferredFinalizeSchedules), "2000 millis");
          for (let tick = 0; tick < 36; tick += 1) {
            yield* TestClock.adjust("2 seconds");
            const pollOutcome = yield* Effect.race(
              Queue.take(deferredFinalizeSchedules).pipe(Effect.as("continued" as const)),
              Fiber.await(runFailed).pipe(Effect.as("failed" as const)),
            );
            if (pollOutcome === "failed") break;
          }
          yield* Fiber.join(runFailed);
          yield* worker.drain();

          const providerSessionId = (yield* orchestrator.getThreadProjection(threadId))
            .providerThreads[0]!.providerSessionId!;
          const liveRuntime = Option.getOrUndefined(yield* sessionManager.get(providerSessionId));
          assert.isDefined(liveRuntime);
          const checkPending = () => liveRuntime!.hasPendingBackgroundWork!;
          // Retired stalled step 2 must NOT permanently pin the session.
          assert.isFalse(yield* checkPending(), "retired stalled step 2 must allow idle release");

          // If the live native process writes a NEW RUNNING step (idx 3 > 2), idle probe MUST
          // return true and block auto-settle so live work is never killed!
          writeSteps(dbPath, [
            {
              idx: 3,
              type: STEP_PLANNER_RESPONSE,
              status: STATUS_RUNNING,
              payload: plannerPayload("New native work"),
            },
          ]);
          assert.isTrue(
            yield* checkPending(),
            "new step idx 3 > retired idx 2 must block premature session release",
          );
          const beforeStep3Settle = yield* orchestrator.getThreadProjection(threadId);
          const blockedByStep3 = yield* orchestrator
            .dispatch({
              type: "thread.auto-settle",
              commandId: CommandId.make("auto-settle-r3-p4-step3"),
              threadId,
              snapshotAt: beforeStep3Settle.thread.updatedAt,
            })
            .pipe(Effect.exit);
          assert.isTrue(Exit.isFailure(blockedByStep3));
          assert.equal(handle.closedCount(), 0);

          // Once step 3 finishes DONE, probe returns false again...
          writeSteps(dbPath, [
            {
              idx: 3,
              type: STEP_PLANNER_RESPONSE,
              status: STATUS_DONE,
              payload: plannerPayload("New native work finished"),
            },
          ]);
          assert.isFalse(yield* checkPending());

          // ...and if a NEW unread high-priority inbox wake arrives before detach, probe MUST
          // return true and block auto-settle again!
          yield* fs.writeFileString(
            path.join(messagesDir, "new-wake.json"),
            JSON.stringify({ id: "new-wake", priority: "MESSAGE_PRIORITY_HIGH" }),
          );
          assert.isTrue(
            yield* checkPending(),
            "new unread inbox wake before detach must still block premature session release",
          );
          const beforeWakeSettle = yield* orchestrator.getThreadProjection(threadId);
          const blockedByWake = yield* orchestrator
            .dispatch({
              type: "thread.auto-settle",
              commandId: CommandId.make("auto-settle-r3-p4-wake"),
              threadId,
              snapshotAt: beforeWakeSettle.thread.updatedAt,
            })
            .pipe(Effect.exit);
          assert.isTrue(Exit.isFailure(blockedByWake));
          assert.equal(handle.closedCount(), 0);

          // Once the inbox wake is read, auto-settle succeeds and releases the session cleanly.
          yield* fs.writeFileString(
            path.join(messagesDir, "read.json"),
            JSON.stringify({ "new-wake": true }),
          );
          const beforeCleanSettle = yield* orchestrator.getThreadProjection(threadId);
          const cleanSettled = yield* orchestrator
            .dispatch({
              type: "thread.auto-settle",
              commandId: CommandId.make("auto-settle-r3-p4-clean"),
              threadId,
              snapshotAt: beforeCleanSettle.thread.updatedAt,
            })
            .pipe(Effect.exit);
          assert.isTrue(Exit.isSuccess(cleanSettled));
        }).pipe(Effect.provide(harnessLayer), Effect.scoped);
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)), Effect.scoped),
  );

  // Round 4 P1-1:
  // After an old unread inbox wake times out (NATIVE_PENDING_REPLY_TIMEOUT), the unchanged old
  // wake does NOT pin idle release, yet a NEW high-priority inbox wake OR a new RUNNING planner
  // step in transcript.jsonl (even before SQLite syncs) MUST still block auto-settle.
  it.effect(
    "after old inbox wake timeout, releases unchanged wake while protecting a new wake or new transcript RUNNING step",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* checkpointWorkspace("agy-r4-p1-1-wake-timeout-new-work");
        const profileDirectory = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-agy-r4-p1-1-",
        });
        const conversations = path.join(profileDirectory, "antigravity-acp", "conversations");
        const sessionId = "agy-r4-p1-1-session";
        const messagesDir = path.join(
          profileDirectory,
          "antigravity-acp",
          "brain",
          sessionId,
          ".system_generated",
          "messages",
        );
        const logsDir = path.join(
          profileDirectory,
          "antigravity-acp",
          "brain",
          sessionId,
          ".system_generated",
          "logs",
        );
        yield* fs.makeDirectory(conversations, { recursive: true });
        yield* fs.makeDirectory(messagesDir, { recursive: true });
        yield* fs.makeDirectory(logsDir, { recursive: true });
        const dbPath = path.join(conversations, `${sessionId}.db`);
        const threadId = ThreadId.make("thread:agy-r4-p1-1");
        const deferredFinalizeSchedules = yield* Queue.unbounded<Duration.Input>();
        const promptSettled = yield* Deferred.make<void>();
        const handles: Array<FakeSessionHandle> = [];
        const selfInvocation = yield* resolveSelfInvocation();

        const adapterLayer = Layer.effect(
          ProviderAdapterRegistry.ProviderAdapterRegistryV2,
          Effect.gen(function* () {
            const continuationRequests =
              yield* ProviderContinuationRequests.ProviderContinuationRequests;
            const adapter = yield* makeAntigravityAdapterV2({
              instanceId,
              profileDirectory,
              selfInvocation,
              continuationRequests,
              testHooks: {
                afterPromptSettledWithBackgroundWork: () =>
                  Deferred.succeed(promptSettled, undefined).pipe(Effect.asVoid),
                onDeferredFinalizeScheduled: (delay) =>
                  Queue.offer(deferredFinalizeSchedules, delay).pipe(Effect.asVoid),
              },
              withProcess: (_stop, task) => task,
              defaultModel: Effect.succeed(modelSelection.model),
              makeRuntime: () =>
                makeFakeAcpRuntime({
                  sessionId,
                  onCreated: (handle) => handles.push(handle),
                  onPrompt: (handle) =>
                    Effect.gen(function* () {
                      yield* handle.sendUpdate({
                        sessionUpdate: "tool_call",
                        ...bgCommand,
                        status: "in_progress",
                      });
                      writeSteps(dbPath, [
                        {
                          idx: 0,
                          type: STEP_USER_INPUT,
                          status: STATUS_DONE,
                          payload: Buffer.from("Start"),
                        },
                        {
                          idx: 1,
                          type: STEP_PLANNER_RESPONSE,
                          status: STATUS_DONE,
                          payload: plannerPayload("Started."),
                        },
                      ]);
                      yield* handle.sendUpdate(usage);
                      return { stopReason: "end_turn" as const };
                    }),
                }),
            });
            return {
              get: (requestedId) =>
                requestedId === instanceId
                  ? Effect.succeed(adapter)
                  : Effect.fail(
                      new ProviderAdapterRegistry.ProviderAdapterRegistryLookupError({
                        instanceId: requestedId,
                      }),
                    ),
              list: () => Effect.succeed([instanceId]),
            };
          }),
        ).pipe(
          Layer.provide(Layer.mergeAll(IdAllocator.layer, TestProviderHost.layer())),
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );

        const harnessLayer = ProviderReplayHarness.layerWithRegistry(
          { name: "agy-r4-p1-1" },
          adapterLayer,
          {
            runEffectWorker: false,
            settings: {
              providerInstances: {
                [instanceId]: {
                  driver: ProviderDriverKind.make("antigravity"),
                  enabled: true,
                  config: {},
                },
              },
            },
          },
        );

        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const sessionManager = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const watch = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
            orchestrator.streamDomainEvents.pipe(
              Stream.filter(predicate),
              Stream.take(1),
              Stream.runDrain,
              Effect.forkScoped({ startImmediately: true }),
            );
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create-r4-p1-1-thread"),
            threadId,
            projectId: ProjectId.make("project:r4-p1-1"),
            title: "R4 P1-1 Wake Timeout New Work",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
            createdBy: "user",
            creationSource: "web",
          });
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("r4-p1-1-turn-1"),
            threadId,
            messageId: MessageId.make("msg:r4-p1-1-1"),
            text: "Start",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          yield* Deferred.await(promptSettled);
          const handle = handles[0]!;
          const run1 = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;

          // Queue old wake-1 and finish command -> enters 2m quiet window -> fails with NATIVE_PENDING_REPLY_TIMEOUT.
          yield* fs.writeFileString(
            path.join(messagesDir, "wake-old.json"),
            JSON.stringify({ id: "wake-old", priority: "MESSAGE_PRIORITY_HIGH" }),
          );
          yield* handle.sendUpdate({
            sessionUpdate: "tool_call_update",
            ...bgCommand,
            status: "completed",
            rawOutput: { output: "ok", exit_code: 0 },
          });
          yield* Queue.clear(deferredFinalizeSchedules);
          yield* handle.sendUpdate(usage);
          assert.equal(yield* Queue.take(deferredFinalizeSchedules), "3000 millis");
          const runFailed = yield* watch(
            (event) =>
              event.type === "run.updated" &&
              event.threadId === threadId &&
              event.payload.id === run1.id &&
              event.payload.status === "failed",
          );
          yield* TestClock.adjust("3 seconds");
          assert.equal(yield* Queue.take(deferredFinalizeSchedules), "2 minutes");
          yield* TestClock.adjust("2 minutes");
          yield* Fiber.join(runFailed);
          yield* worker.drain();

          const providerSessionId = (yield* orchestrator.getThreadProjection(threadId))
            .providerThreads[0]!.providerSessionId!;
          const liveRuntime = Option.getOrUndefined(yield* sessionManager.get(providerSessionId));
          assert.isDefined(liveRuntime);
          const checkPending = () => liveRuntime!.hasPendingBackgroundWork!;

          // 1. Unchanged retired wake-old does NOT pin the session.
          assert.isFalse(
            yield* checkPending(),
            "unchanged retired wake-old must not pin session release",
          );

          // 2. Old wake-old marked read + NEW high-priority wake-new arrives -> blocks auto-settle!
          yield* fs.writeFileString(
            path.join(messagesDir, "read.json"),
            JSON.stringify({ "wake-old": true }),
          );
          yield* fs.writeFileString(
            path.join(messagesDir, "wake-new.json"),
            JSON.stringify({ id: "wake-new", priority: "MESSAGE_PRIORITY_HIGH" }),
          );
          assert.isTrue(
            yield* checkPending(),
            "newly arrived high-priority wake-new must still report pending work",
          );
          const beforeNewWake = yield* orchestrator.getThreadProjection(threadId);
          const blockedByNewWake = yield* orchestrator
            .dispatch({
              type: "thread.auto-settle",
              commandId: CommandId.make("auto-settle-r4-p1-1-new-wake"),
              threadId,
              snapshotAt: beforeNewWake.thread.updatedAt,
            })
            .pipe(Effect.exit);
          assert.isTrue(Exit.isFailure(blockedByNewWake));
          assert.equal(handle.closedCount(), 0);

          // 3. wake-new read, transcript.jsonl gets RUNNING planner (SQLite NOT synced yet) -> blocks auto-settle!
          yield* fs.writeFileString(
            path.join(messagesDir, "read.json"),
            JSON.stringify({ "wake-old": true, "wake-new": true }),
          );
          yield* fs.writeFileString(
            path.join(logsDir, "transcript.jsonl"),
            `${JSON.stringify({
              step_index: 2,
              type: "PLANNER_RESPONSE",
              status: "RUNNING",
              content: "Working on new wake...",
            })}\n`,
          );
          assert.isTrue(
            yield* checkPending(),
            "new RUNNING planner in transcript.jsonl before SQLite sync must block auto-settle",
          );
          const beforeTranscriptRun = yield* orchestrator.getThreadProjection(threadId);
          const blockedByTranscript = yield* orchestrator
            .dispatch({
              type: "thread.auto-settle",
              commandId: CommandId.make("auto-settle-r4-p1-1-transcript"),
              threadId,
              snapshotAt: beforeTranscriptRun.thread.updatedAt,
            })
            .pipe(Effect.exit);
          assert.isTrue(Exit.isFailure(blockedByTranscript));
          assert.equal(handle.closedCount(), 0);

          // 4. Once transcript finishes DONE, auto-settle succeeds cleanly.
          yield* fs.writeFileString(
            path.join(logsDir, "transcript.jsonl"),
            `${JSON.stringify({
              step_index: 2,
              type: "PLANNER_RESPONSE",
              status: "DONE",
              content: "Finished.",
            })}\n`,
          );
          assert.isFalse(yield* checkPending());
          const beforeFinalSettle = yield* orchestrator.getThreadProjection(threadId);
          const settled = yield* orchestrator
            .dispatch({
              type: "thread.auto-settle",
              commandId: CommandId.make("auto-settle-r4-p1-1-clean"),
              threadId,
              snapshotAt: beforeFinalSettle.thread.updatedAt,
            })
            .pipe(Effect.exit);
          assert.isTrue(Exit.isSuccess(settled));
        }).pipe(Effect.provide(harnessLayer), Effect.scoped);
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)), Effect.scoped),
  );

  // Round 4 P1-2:
  // When both SQLite and transcript.jsonl end on a HIGH SYSTEM_MESSAGE at idx 2 (inbox already
  // read) and `in_progress/pending_reply` times out, retired idx 2 must NOT permanently pin idle
  // release, while a NEW HIGH SYSTEM_MESSAGE at idx 3 MUST still block auto-settle.
  it.effect(
    "releases retired HIGH SYSTEM_MESSAGE at idx 2 on idle probe while protecting newer HIGH SYSTEM_MESSAGE at idx 3",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* checkpointWorkspace("agy-r4-p1-2-retired-high-sysmsg");
        const profileDirectory = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-agy-r4-p1-2-",
        });
        const conversations = path.join(profileDirectory, "antigravity-acp", "conversations");
        const sessionId = "agy-r4-p1-2-session";
        const logsDir = path.join(
          profileDirectory,
          "antigravity-acp",
          "brain",
          sessionId,
          ".system_generated",
          "logs",
        );
        yield* fs.makeDirectory(conversations, { recursive: true });
        yield* fs.makeDirectory(logsDir, { recursive: true });
        const dbPath = path.join(conversations, `${sessionId}.db`);
        const threadId = ThreadId.make("thread:agy-r4-p1-2");
        const deferredFinalizeSchedules = yield* Queue.unbounded<Duration.Input>();
        const promptSettled = yield* Deferred.make<void>();
        const handles: Array<FakeSessionHandle> = [];
        const selfInvocation = yield* resolveSelfInvocation();

        const adapterLayer = Layer.effect(
          ProviderAdapterRegistry.ProviderAdapterRegistryV2,
          Effect.gen(function* () {
            const continuationRequests =
              yield* ProviderContinuationRequests.ProviderContinuationRequests;
            const adapter = yield* makeAntigravityAdapterV2({
              instanceId,
              profileDirectory,
              selfInvocation,
              continuationRequests,
              testHooks: {
                afterPromptSettledWithBackgroundWork: () =>
                  Deferred.succeed(promptSettled, undefined).pipe(Effect.asVoid),
                onDeferredFinalizeScheduled: (delay) =>
                  Queue.offer(deferredFinalizeSchedules, delay).pipe(Effect.asVoid),
              },
              withProcess: (_stop, task) => task,
              defaultModel: Effect.succeed(modelSelection.model),
              makeRuntime: () =>
                makeFakeAcpRuntime({
                  sessionId,
                  onCreated: (handle) => handles.push(handle),
                  onPrompt: (handle) =>
                    Effect.gen(function* () {
                      yield* handle.sendUpdate({
                        sessionUpdate: "tool_call",
                        ...bgCommand,
                        status: "in_progress",
                      });
                      writeSteps(dbPath, [
                        {
                          idx: 0,
                          type: STEP_USER_INPUT,
                          status: STATUS_DONE,
                          payload: Buffer.from("Start"),
                        },
                        {
                          idx: 1,
                          type: STEP_PLANNER_RESPONSE,
                          status: STATUS_DONE,
                          payload: plannerPayload("Started."),
                        },
                      ]);
                      yield* handle.sendUpdate(usage);
                      return { stopReason: "end_turn" as const };
                    }),
                }),
            });
            return {
              get: (requestedId) =>
                requestedId === instanceId
                  ? Effect.succeed(adapter)
                  : Effect.fail(
                      new ProviderAdapterRegistry.ProviderAdapterRegistryLookupError({
                        instanceId: requestedId,
                      }),
                    ),
              list: () => Effect.succeed([instanceId]),
            };
          }),
        ).pipe(
          Layer.provide(Layer.mergeAll(IdAllocator.layer, TestProviderHost.layer())),
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );

        const harnessLayer = ProviderReplayHarness.layerWithRegistry(
          { name: "agy-r4-p1-2" },
          adapterLayer,
          {
            runEffectWorker: false,
            settings: {
              providerInstances: {
                [instanceId]: {
                  driver: ProviderDriverKind.make("antigravity"),
                  enabled: true,
                  config: {},
                },
              },
            },
          },
        );

        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const sessionManager = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const watch = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
            orchestrator.streamDomainEvents.pipe(
              Stream.filter(predicate),
              Stream.take(1),
              Stream.runDrain,
              Effect.forkScoped({ startImmediately: true }),
            );
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create-r4-p1-2-thread"),
            threadId,
            projectId: ProjectId.make("project:r4-p1-2"),
            title: "R4 P1-2 Retired HIGH SYSTEM_MESSAGE",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
            createdBy: "user",
            creationSource: "web",
          });
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("r4-p1-2-turn-1"),
            threadId,
            messageId: MessageId.make("msg:r4-p1-2-1"),
            text: "Start",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          yield* Deferred.await(promptSettled);
          const handle = handles[0]!;
          const run1 = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;

          // Both SQLite and transcript.jsonl end on HIGH SYSTEM_MESSAGE at idx 2 (inbox empty/read).
          writeSteps(dbPath, [
            {
              idx: 2,
              type: STEP_SYSTEM_MESSAGE,
              status: STATUS_DONE,
              payload: Buffer.from("priority=MESSAGE_PRIORITY_HIGH stalled wake"),
            },
          ]);
          yield* fs.writeFileString(
            path.join(logsDir, "transcript.jsonl"),
            `${JSON.stringify({
              step_index: 2,
              type: "SYSTEM_MESSAGE",
              status: "DONE",
              content: "priority=MESSAGE_PRIORITY_HIGH stalled wake",
            })}\n`,
          );
          yield* handle.sendUpdate({
            sessionUpdate: "tool_call_update",
            ...bgCommand,
            status: "completed",
            rawOutput: { output: "ok", exit_code: 0 },
          });
          yield* Queue.clear(deferredFinalizeSchedules);
          yield* handle.sendUpdate(usage);
          assert.equal(yield* Queue.take(deferredFinalizeSchedules), "3000 millis");
          const runFailed = yield* watch(
            (event) =>
              event.type === "run.updated" &&
              event.threadId === threadId &&
              event.payload.id === run1.id &&
              event.payload.status === "failed",
          );
          yield* TestClock.adjust("3 seconds");
          assert.equal(yield* Queue.take(deferredFinalizeSchedules), "2000 millis");
          // pending_reply wait expires after 2m (60 x 2s polls).
          for (let tick = 0; tick < 65; tick += 1) {
            yield* TestClock.adjust("2 seconds");
            const pollOutcome = yield* Effect.race(
              Queue.take(deferredFinalizeSchedules).pipe(Effect.as("continued" as const)),
              Fiber.await(runFailed).pipe(Effect.as("failed" as const)),
            );
            if (pollOutcome === "failed") break;
          }
          yield* Fiber.join(runFailed);
          yield* worker.drain();

          const providerSessionId = (yield* orchestrator.getThreadProjection(threadId))
            .providerThreads[0]!.providerSessionId!;
          const liveRuntime = Option.getOrUndefined(yield* sessionManager.get(providerSessionId));
          assert.isDefined(liveRuntime);
          const checkPending = () => liveRuntime!.hasPendingBackgroundWork!;

          // 1. Retired HIGH SYSTEM_MESSAGE idx 2 must NOT permanently pin idle release.
          assert.isFalse(
            yield* checkPending(),
            "retired HIGH SYSTEM_MESSAGE idx 2 must allow idle release",
          );

          // 2. Newer HIGH SYSTEM_MESSAGE at idx 3 (> 2) MUST block auto-settle!
          yield* fs.writeFileString(
            path.join(logsDir, "transcript.jsonl"),
            `${JSON.stringify({
              step_index: 3,
              type: "SYSTEM_MESSAGE",
              status: "DONE",
              content: "priority=MESSAGE_PRIORITY_HIGH fresh wake",
            })}\n`,
          );
          assert.isTrue(
            yield* checkPending(),
            "newer HIGH SYSTEM_MESSAGE at idx 3 must block premature session release",
          );
          const beforeIdx3Settle = yield* orchestrator.getThreadProjection(threadId);
          const blockedByIdx3 = yield* orchestrator
            .dispatch({
              type: "thread.auto-settle",
              commandId: CommandId.make("auto-settle-r4-p1-2-idx3"),
              threadId,
              snapshotAt: beforeIdx3Settle.thread.updatedAt,
            })
            .pipe(Effect.exit);
          assert.isTrue(Exit.isFailure(blockedByIdx3));
          assert.equal(handle.closedCount(), 0);

          // 3. Once idx 4 finishes DONE, auto-settle succeeds cleanly.
          yield* fs.writeFileString(
            path.join(logsDir, "transcript.jsonl"),
            `${JSON.stringify({
              step_index: 4,
              type: "PLANNER_RESPONSE",
              status: "DONE",
              content: "Handled fresh wake.",
            })}\n`,
          );
          assert.isFalse(yield* checkPending());
          const beforeClean = yield* orchestrator.getThreadProjection(threadId);
          const settled = yield* orchestrator
            .dispatch({
              type: "thread.auto-settle",
              commandId: CommandId.make("auto-settle-r4-p1-2-clean"),
              threadId,
              snapshotAt: beforeClean.thread.updatedAt,
            })
            .pipe(Effect.exit);
          assert.isTrue(Exit.isSuccess(settled));
        }).pipe(Effect.provide(harnessLayer), Effect.scoped);
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)), Effect.scoped),
  );

  // Round 5 P1-1:
  // Pending-reply quiet windows bind the wake identity at window START, never at timeout END:
  // - Case A: wake A starts waiting; before 2m expires, A is read and fresh wake B arrives -> B
  //   gets its own fresh 2m window (does NOT inherit A's deadline) and completes once answered.
  // - Case B: wake A1 starts waiting; before 2m expires, A1 stays unread and fresh wake B1 also
  //   arrives -> A1 times out retiring ONLY A1 (NEVER B1), so idle probe still protects B1.
  it.effect(
    "binds pending-reply identity at window start so newer wakes neither inherit old deadlines nor get retired",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* checkpointWorkspace("agy-r5-p1-1-bound-start-snapshot");
        const profileDirectory = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-agy-r5-p1-1-",
        });
        const conversations = path.join(profileDirectory, "antigravity-acp", "conversations");
        const sessionId = "agy-r5-p1-1-session";
        const messagesDir = path.join(
          profileDirectory,
          "antigravity-acp",
          "brain",
          sessionId,
          ".system_generated",
          "messages",
        );
        yield* fs.makeDirectory(conversations, { recursive: true });
        yield* fs.makeDirectory(messagesDir, { recursive: true });
        const dbPath = path.join(conversations, `${sessionId}.db`);
        const threadId = ThreadId.make("thread:agy-r5-p1-1");
        const deferredFinalizeSchedules = yield* Queue.unbounded<Duration.Input>();
        const promptSettled = yield* Queue.unbounded<void>();
        const handles: Array<FakeSessionHandle> = [];
        let turnNum = 0;
        const selfInvocation = yield* resolveSelfInvocation();

        const adapterLayer = Layer.effect(
          ProviderAdapterRegistry.ProviderAdapterRegistryV2,
          Effect.gen(function* () {
            const continuationRequests =
              yield* ProviderContinuationRequests.ProviderContinuationRequests;
            const adapter = yield* makeAntigravityAdapterV2({
              instanceId,
              profileDirectory,
              selfInvocation,
              continuationRequests,
              testHooks: {
                afterPromptSettledWithBackgroundWork: () =>
                  Queue.offer(promptSettled, undefined).pipe(Effect.asVoid),
                onDeferredFinalizeScheduled: (delay) =>
                  Queue.offer(deferredFinalizeSchedules, delay).pipe(Effect.asVoid),
              },
              withProcess: (_stop, task) => task,
              defaultModel: Effect.succeed(modelSelection.model),
              makeRuntime: () =>
                makeFakeAcpRuntime({
                  sessionId,
                  onCreated: (handle) => handles.push(handle),
                  onPrompt: (handle) =>
                    Effect.gen(function* () {
                      const currentTurn = ++turnNum;
                      const baseIdx = (currentTurn - 1) * 2;
                      yield* handle.sendUpdate({
                        sessionUpdate: "tool_call",
                        ...bgCommand,
                        status: "in_progress",
                      });
                      writeSteps(dbPath, [
                        {
                          idx: baseIdx,
                          type: STEP_USER_INPUT,
                          status: STATUS_DONE,
                          payload: Buffer.from(`Turn ${currentTurn}`),
                        },
                        {
                          idx: baseIdx + 1,
                          type: STEP_PLANNER_RESPONSE,
                          status: STATUS_DONE,
                          payload: plannerPayload(`Started ${currentTurn}.`),
                        },
                      ]);
                      yield* handle.sendUpdate(usage);
                      return { stopReason: "end_turn" as const };
                    }),
                }),
            });
            return {
              get: (requestedId) =>
                requestedId === instanceId
                  ? Effect.succeed(adapter)
                  : Effect.fail(
                      new ProviderAdapterRegistry.ProviderAdapterRegistryLookupError({
                        instanceId: requestedId,
                      }),
                    ),
              list: () => Effect.succeed([instanceId]),
            };
          }),
        ).pipe(
          Layer.provide(Layer.mergeAll(IdAllocator.layer, TestProviderHost.layer())),
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );

        const harnessLayer = ProviderReplayHarness.layerWithRegistry(
          { name: "agy-r5-p1-1" },
          adapterLayer,
          {
            runEffectWorker: false,
            settings: {
              providerInstances: {
                [instanceId]: {
                  driver: ProviderDriverKind.make("antigravity"),
                  enabled: true,
                  config: {},
                },
              },
            },
          },
        );

        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const sessionManager = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const watch = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
            orchestrator.streamDomainEvents.pipe(
              Stream.filter(predicate),
              Stream.take(1),
              Stream.runDrain,
              Effect.forkScoped({ startImmediately: true }),
            );
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create-r5-p1-1-thread"),
            threadId,
            projectId: ProjectId.make("project:r5-p1-1"),
            title: "R5 P1-1 Bound Start Snapshot",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
            createdBy: "user",
            creationSource: "web",
          });

          // Case A: wake-A starts waiting, A is read before 2m and wake-B arrives -> B gets its
          // own fresh 2m window and completes cleanly when answered.
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("r5-p1-1-turn-1"),
            threadId,
            messageId: MessageId.make("msg:r5-p1-1-1"),
            text: "Turn 1",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          yield* Queue.take(promptSettled);
          const handle1 = handles[0]!;
          const run1 = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;

          yield* fs.writeFileString(
            path.join(messagesDir, "wake-a.json"),
            JSON.stringify({ id: "wake-a", priority: "MESSAGE_PRIORITY_HIGH" }),
          );
          yield* handle1.sendUpdate({
            sessionUpdate: "tool_call_update",
            ...bgCommand,
            status: "completed",
            rawOutput: { output: "ok", exit_code: 0 },
          });
          yield* Queue.clear(deferredFinalizeSchedules);
          yield* handle1.sendUpdate(usage);
          assert.equal(yield* Queue.take(deferredFinalizeSchedules), "3000 millis");
          // At 3s: wake-a bound at window start -> 2m window starts.
          yield* TestClock.adjust("3 seconds");
          assert.equal(yield* Queue.take(deferredFinalizeSchedules), "2 minutes");

          // Before 2m expires: wake-a is read and fresh wake-b arrives.
          yield* TestClock.adjust("110 seconds");
          yield* fs.writeFileString(
            path.join(messagesDir, "read.json"),
            JSON.stringify({ "wake-a": true }),
          );
          yield* fs.writeFileString(
            path.join(messagesDir, "wake-b.json"),
            JSON.stringify({ id: "wake-b", priority: "MESSAGE_PRIORITY_HIGH" }),
          );
          // Cross original 2m deadline: MUST NOT fail or retire wake-b; must start fresh 2m window!
          yield* TestClock.adjust("10 seconds");
          assert.equal(yield* Queue.take(deferredFinalizeSchedules), "2 minutes");
          assert.equal(
            (yield* orchestrator.getThreadProjection(threadId)).runs[0]!.status,
            "running",
            "fresh wake-b must receive its own 2m quiet window instead of inheriting wake-a's deadline",
          );

          // Answer wake-b and verify Turn 1 completes cleanly.
          const run1Completed = yield* watch(
            (event) =>
              event.type === "run.updated" &&
              event.threadId === threadId &&
              event.payload.id === run1.id &&
              event.payload.status === "completed",
          );
          yield* fs.writeFileString(
            path.join(messagesDir, "read.json"),
            JSON.stringify({ "wake-a": true, "wake-b": true }),
          );
          yield* TestClock.adjust("2 minutes");
          yield* Fiber.join(run1Completed);
          yield* worker.drain();

          // Case B: wake-a1 starts waiting, stays unread while fresh wake-b1 also arrives before
          // timeout -> Turn 2 times out retiring ONLY wake-a1, so wake-b1 still blocks auto-settle!
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("r5-p1-1-turn-2"),
            threadId,
            messageId: MessageId.make("msg:r5-p1-1-2"),
            text: "Turn 2",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          yield* Queue.take(promptSettled);
          const run2 = (yield* orchestrator.getThreadProjection(threadId)).runs[1]!;

          yield* fs.writeFileString(
            path.join(messagesDir, "wake-a1.json"),
            JSON.stringify({ id: "wake-a1", priority: "MESSAGE_PRIORITY_HIGH" }),
          );
          yield* handle1.sendUpdate({
            sessionUpdate: "tool_call_update",
            ...bgCommand,
            status: "completed",
            rawOutput: { output: "ok", exit_code: 0 },
          });
          yield* Queue.clear(deferredFinalizeSchedules);
          yield* handle1.sendUpdate(usage);
          assert.equal(yield* Queue.take(deferredFinalizeSchedules), "3000 millis");
          const run2Failed = yield* watch(
            (event) =>
              event.type === "run.updated" &&
              event.threadId === threadId &&
              event.payload.id === run2.id &&
              event.payload.status === "failed",
          );
          yield* TestClock.adjust("3 seconds");
          assert.equal(yield* Queue.take(deferredFinalizeSchedules), "2 minutes");

          // wake-a1 stays unread; fresh wake-b1 arrives shortly before timeout.
          yield* TestClock.adjust("115 seconds");
          yield* fs.writeFileString(
            path.join(messagesDir, "wake-b1.json"),
            JSON.stringify({ id: "wake-b1", priority: "MESSAGE_PRIORITY_HIGH" }),
          );
          yield* TestClock.adjust("5 seconds");
          yield* Fiber.join(run2Failed);
          yield* worker.drain();

          const providerSessionId = (yield* orchestrator.getThreadProjection(threadId))
            .providerThreads[0]!.providerSessionId!;
          const liveRuntime = Option.getOrUndefined(yield* sessionManager.get(providerSessionId));
          assert.isDefined(liveRuntime);
          // wake-b1 was NOT present at window start, so ONLY wake-a1 was retired -> wake-b1 is protected!
          assert.isTrue(
            yield* liveRuntime!.hasPendingBackgroundWork!,
            "fresh wake-b1 arriving during wake-a1's timeout window must NOT be retired",
          );
          const beforeSettle = yield* orchestrator.getThreadProjection(threadId);
          const blockedByB1 = yield* orchestrator
            .dispatch({
              type: "thread.auto-settle",
              commandId: CommandId.make("auto-settle-r5-p1-1-b1"),
              threadId,
              snapshotAt: beforeSettle.thread.updatedAt,
            })
            .pipe(Effect.exit);
          assert.isTrue(Exit.isFailure(blockedByB1));
          assert.equal(handle1.closedCount(), 0);
        }).pipe(Effect.provide(harnessLayer), Effect.scoped);
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)), Effect.scoped),
  );

  // Round 5 P1-2:
  // When Antigravity's `snapshotPendingReply` times out (> 5s), the adapter must NOT enable
  // `retiredPendingReplyFallback` to skip future `hasPendingReply` probes: subsequent idle probes
  // must still read inbox & transcript and protect new wakes and transcript-only RUNNING/HIGH steps.
  it.effect(
    "keeps running inbox and transcript idle probes even if snapshotPendingReply times out",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* checkpointWorkspace("agy-r5-p1-2-snapshot-timeout");
        const profileDirectory = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-agy-r5-p1-2-",
        });
        const conversations = path.join(profileDirectory, "antigravity-acp", "conversations");
        const sessionId = "agy-r5-p1-2-session";
        const messagesDir = path.join(
          profileDirectory,
          "antigravity-acp",
          "brain",
          sessionId,
          ".system_generated",
          "messages",
        );
        const logsDir = path.join(
          profileDirectory,
          "antigravity-acp",
          "brain",
          sessionId,
          ".system_generated",
          "logs",
        );
        yield* fs.makeDirectory(conversations, { recursive: true });
        yield* fs.makeDirectory(messagesDir, { recursive: true });
        yield* fs.makeDirectory(logsDir, { recursive: true });
        const dbPath = path.join(conversations, `${sessionId}.db`);
        const threadId = ThreadId.make("thread:agy-r5-p1-2");
        const deferredFinalizeSchedules = yield* Queue.unbounded<Duration.Input>();
        const promptSettled = yield* Deferred.make<void>();
        const snapshotStarts = yield* Queue.unbounded<void>();
        const handles: Array<FakeSessionHandle> = [];
        let hasPendingReplyCalls = 0;
        const selfInvocation = yield* resolveSelfInvocation();

        const adapterLayer = Layer.effect(
          ProviderAdapterRegistry.ProviderAdapterRegistryV2,
          Effect.gen(function* () {
            const continuationRequests =
              yield* ProviderContinuationRequests.ProviderContinuationRequests;
            const host = yield* ProviderHost.ProviderHost;
            const random = yield* SecureRandom.SecureRandom;
            const baseFlavor = makeAntigravityAcpAdapterFlavor({
              instanceId,
              profileDirectory,
              selfInvocation,
              continuationRequests,
              withProcess: (_stop, task) => task,
              defaultModel: Effect.succeed(modelSelection.model),
              makeRuntime: () =>
                makeFakeAcpRuntime({
                  sessionId,
                  onCreated: (handle) => handles.push(handle),
                  onPrompt: (handle) =>
                    Effect.gen(function* () {
                      yield* handle.sendUpdate({
                        sessionUpdate: "tool_call",
                        ...bgCommand,
                        status: "in_progress",
                      });
                      writeSteps(dbPath, [
                        {
                          idx: 0,
                          type: STEP_USER_INPUT,
                          status: STATUS_DONE,
                          payload: Buffer.from("Start"),
                        },
                        {
                          idx: 1,
                          type: STEP_PLANNER_RESPONSE,
                          status: STATUS_DONE,
                          payload: plannerPayload("Started."),
                        },
                      ]);
                      yield* handle.sendUpdate(usage);
                      return { stopReason: "end_turn" as const };
                    }),
                }),
              random,
              fileSystem: fs,
              path,
              host,
            });
            const { hasPendingReplyStatus: _omittedStatus, ...baseFlavorNoPendingStatus } =
              baseFlavor;
            const adapter = yield* AcpAdapterV2.makeAcpAdapterV2({
              instanceId,
              selfInvocation,
              continuationRequests,
              testHooks: {
                afterPromptSettledWithBackgroundWork: () =>
                  Deferred.succeed(promptSettled, undefined).pipe(Effect.asVoid),
                onDeferredFinalizeScheduled: (delay) =>
                  Queue.offer(deferredFinalizeSchedules, delay).pipe(Effect.asVoid),
              },
              flavor: {
                ...baseFlavorNoPendingStatus,
                hasPendingReply: (sid, opts) =>
                  Effect.suspend(() => {
                    hasPendingReplyCalls += 1;
                    return baseFlavor.hasPendingReply!(sid, opts);
                  }),
                // Simulate a slow snapshot read exceeding PROMPT_OUTCOME_CHECK_TIMEOUT (5s).
                snapshotPendingReply: () =>
                  Queue.offer(snapshotStarts, undefined).pipe(
                    Effect.andThen(Effect.sleep("6 seconds")),
                    Effect.as(undefined),
                  ),
              },
            });
            return {
              get: (requestedId) =>
                requestedId === instanceId
                  ? Effect.succeed(adapter)
                  : Effect.fail(
                      new ProviderAdapterRegistry.ProviderAdapterRegistryLookupError({
                        instanceId: requestedId,
                      }),
                    ),
              list: () => Effect.succeed([instanceId]),
            };
          }),
        ).pipe(
          Layer.provide(Layer.mergeAll(IdAllocator.layer, TestProviderHost.layer())),
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );

        const harnessLayer = ProviderReplayHarness.layerWithRegistry(
          { name: "agy-r5-p1-2" },
          adapterLayer,
          {
            runEffectWorker: false,
            settings: {
              providerInstances: {
                [instanceId]: {
                  driver: ProviderDriverKind.make("antigravity"),
                  enabled: true,
                  config: {},
                },
              },
            },
          },
        );

        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const sessionManager = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const watch = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
            orchestrator.streamDomainEvents.pipe(
              Stream.filter(predicate),
              Stream.take(1),
              Stream.runDrain,
              Effect.forkScoped({ startImmediately: true }),
            );
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create-r5-p1-2-thread"),
            threadId,
            projectId: ProjectId.make("project:r5-p1-2"),
            title: "R5 P1-2 Snapshot Timeout",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
            createdBy: "user",
            creationSource: "web",
          });
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("r5-p1-2-turn-1"),
            threadId,
            messageId: MessageId.make("msg:r5-p1-2-1"),
            text: "Start",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          yield* Deferred.await(promptSettled);
          const handle = handles[0]!;
          const run1 = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;

          yield* fs.writeFileString(
            path.join(messagesDir, "wake-old.json"),
            JSON.stringify({ id: "wake-old", priority: "MESSAGE_PRIORITY_HIGH" }),
          );
          yield* handle.sendUpdate({
            sessionUpdate: "tool_call_update",
            ...bgCommand,
            status: "completed",
            rawOutput: { output: "ok", exit_code: 0 },
          });
          yield* Queue.clear(deferredFinalizeSchedules);
          yield* handle.sendUpdate(usage);
          assert.equal(yield* Queue.take(deferredFinalizeSchedules), "3000 millis");
          const runFailed = yield* watch(
            (event) =>
              event.type === "run.updated" &&
              event.threadId === threadId &&
              event.payload.id === run1.id &&
              event.payload.status === "failed",
          );
          // 3s debounce triggers pendingReply -> wait until snapshotPendingReply actually starts,
          // then advance 5s so ONLY snapshotPendingReply hits PROMPT_OUTCOME_CHECK_TIMEOUT (5s).
          yield* TestClock.adjust("3 seconds");
          yield* Queue.take(snapshotStarts);
          yield* TestClock.adjust("5 seconds");
          assert.equal(yield* Queue.take(deferredFinalizeSchedules), "2 minutes");
          // Expiry tick also attempts a bounded snapshot check before timing out.
          yield* TestClock.adjust("2 minutes");
          yield* Queue.take(snapshotStarts);
          yield* TestClock.adjust("5 seconds");
          yield* Fiber.join(runFailed);
          yield* worker.drain();

          const providerSessionId = (yield* orchestrator.getThreadProjection(threadId))
            .providerThreads[0]!.providerSessionId!;
          const liveRuntime = Option.getOrUndefined(yield* sessionManager.get(providerSessionId));
          assert.isDefined(liveRuntime);
          const checkPending = () => liveRuntime!.hasPendingBackgroundWork!;

          // Mark old wake read and test all 3 new-work channels: inbox probe MUST still be called!
          yield* fs.writeFileString(
            path.join(messagesDir, "read.json"),
            JSON.stringify({ "wake-old": true }),
          );
          const callsBefore = hasPendingReplyCalls;

          // 1. New high-priority inbox wake -> true (and hasPendingReply was invoked!)
          yield* fs.writeFileString(
            path.join(messagesDir, "wake-fresh.json"),
            JSON.stringify({ id: "wake-fresh", priority: "MESSAGE_PRIORITY_HIGH" }),
          );
          assert.isTrue(yield* checkPending());
          assert.isAbove(hasPendingReplyCalls, callsBefore);

          // 2. Transcript-only RUNNING planner (SQLite unchanged) -> true
          yield* fs.writeFileString(
            path.join(messagesDir, "read.json"),
            JSON.stringify({ "wake-old": true, "wake-fresh": true }),
          );
          yield* fs.writeFileString(
            path.join(logsDir, "transcript.jsonl"),
            `${JSON.stringify({
              step_index: 2,
              type: "PLANNER_RESPONSE",
              status: "RUNNING",
              content: "Running...",
            })}\n`,
          );
          assert.isTrue(yield* checkPending());

          // 3. Transcript-only HIGH SYSTEM_MESSAGE -> true
          yield* fs.writeFileString(
            path.join(logsDir, "transcript.jsonl"),
            `${JSON.stringify({
              step_index: 3,
              type: "SYSTEM_MESSAGE",
              status: "DONE",
              content: "priority=MESSAGE_PRIORITY_HIGH wake",
            })}\n`,
          );
          assert.isTrue(yield* checkPending());

          // 4. Once transcript finishes DONE, idle probe returns false cleanly.
          yield* fs.writeFileString(
            path.join(logsDir, "transcript.jsonl"),
            `${JSON.stringify({
              step_index: 4,
              type: "PLANNER_RESPONSE",
              status: "DONE",
              content: "Done.",
            })}\n`,
          );
          assert.isFalse(yield* checkPending());
        }).pipe(Effect.provide(harnessLayer), Effect.scoped);
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)), Effect.scoped),
  );

  // Round 6 P1:
  // On inactivity expiry when old wake A is STILL unread, if new wake B OR a new transcript
  // RUNNING planner step has arrived, `retireInactivePrompt` must NOT close `runtimeScope` — it
  // must retire old A into the wait baseline and rearm so the new work gets its own full window.
  it.effect(
    "keeps runtimeScope alive on inactivity check when new wake or transcript RUNNING arrives while old wake stays unread",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* checkpointWorkspace("agy-r6-p1-inactivity-new-work");
        const profileDirectory = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-agy-r6-p1-",
        });
        const conversations = path.join(profileDirectory, "antigravity-acp", "conversations");
        const sessionId = "agy-r6-p1-session";
        const messagesDir = path.join(
          profileDirectory,
          "antigravity-acp",
          "brain",
          sessionId,
          ".system_generated",
          "messages",
        );
        const logsDir = path.join(
          profileDirectory,
          "antigravity-acp",
          "brain",
          sessionId,
          ".system_generated",
          "logs",
        );
        yield* fs.makeDirectory(conversations, { recursive: true });
        yield* fs.makeDirectory(messagesDir, { recursive: true });
        yield* fs.makeDirectory(logsDir, { recursive: true });
        const dbPath = path.join(conversations, `${sessionId}.db`);
        const threadId = ThreadId.make("thread:agy-r6-p1");
        const promptStarted = yield* Deferred.make<void>();
        const scopeClosed = yield* Deferred.make<void>();
        const inactivityChecks = yield* Queue.unbounded<"done" | "rearm" | "retired">();
        let runtimeScopeClosedCount = 0;
        const selfInvocation = yield* resolveSelfInvocation();

        const adapterLayer = Layer.effect(
          ProviderAdapterRegistry.ProviderAdapterRegistryV2,
          Effect.gen(function* () {
            const continuationRequests =
              yield* ProviderContinuationRequests.ProviderContinuationRequests;
            const adapter = yield* makeAntigravityAdapterV2({
              instanceId,
              profileDirectory,
              selfInvocation,
              continuationRequests,
              testHooks: {
                onPromptInactivityCheck: (outcome) =>
                  Queue.offer(inactivityChecks, outcome).pipe(Effect.asVoid),
              },
              withProcess: (_stop, task) => task,
              defaultModel: Effect.succeed(modelSelection.model),
              makeRuntime: () =>
                Effect.addFinalizer(() =>
                  Effect.sync(() => {
                    runtimeScopeClosedCount += 1;
                  }).pipe(Effect.andThen(Deferred.succeed(scopeClosed, undefined)), Effect.asVoid),
                ).pipe(
                  Effect.andThen(
                    makeFakeAcpRuntime({
                      sessionId,
                      onPrompt: () =>
                        Effect.gen(function* () {
                          writeSteps(dbPath, [
                            {
                              idx: 0,
                              type: STEP_USER_INPUT,
                              status: STATUS_DONE,
                              payload: Buffer.from("Silent turn"),
                            },
                            {
                              idx: 1,
                              type: STEP_PLANNER_RESPONSE,
                              status: STATUS_DONE,
                              payload: plannerPayload("Initial reply done."),
                            },
                          ]);
                          yield* Deferred.succeed(promptStarted, undefined);
                          yield* Deferred.await(scopeClosed);
                          return { stopReason: "cancelled" as const };
                        }),
                    }),
                  ),
                ),
            });
            return {
              get: (requestedId) =>
                requestedId === instanceId
                  ? Effect.succeed(adapter)
                  : Effect.fail(
                      new ProviderAdapterRegistry.ProviderAdapterRegistryLookupError({
                        instanceId: requestedId,
                      }),
                    ),
              list: () => Effect.succeed([instanceId]),
            };
          }),
        ).pipe(
          Layer.provide(Layer.mergeAll(IdAllocator.layer, TestProviderHost.layer())),
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );

        const harnessLayer = ProviderReplayHarness.layerWithRegistry(
          { name: "agy-r6-p1" },
          adapterLayer,
          {
            runEffectWorker: false,
            settings: {
              providerInstances: {
                [instanceId]: {
                  driver: ProviderDriverKind.make("antigravity"),
                  enabled: true,
                  config: {},
                },
              },
            },
          },
        );

        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const sessionManager = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const watch = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
            orchestrator.streamDomainEvents.pipe(
              Stream.filter(predicate),
              Stream.take(1),
              Stream.runDrain,
              Effect.forkScoped({ startImmediately: true }),
            );
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create-r6-p1-thread"),
            threadId,
            projectId: ProjectId.make("project:r6-p1"),
            title: "R6 P1 Inactivity Preserves Scope For New Work",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
            createdBy: "user",
            creationSource: "web",
          });
          yield* fs.writeFileString(
            path.join(messagesDir, "wake-a.json"),
            JSON.stringify({ id: "wake-a", priority: "MESSAGE_PRIORITY_HIGH" }),
          );
          const runFailed = yield* watch(
            (event) =>
              event.type === "run.updated" &&
              event.threadId === threadId &&
              event.payload.ordinal === 1 &&
              event.payload.status === "failed",
          );
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("r6-p1-turn-1"),
            threadId,
            messageId: MessageId.make("msg:r6-p1-1"),
            text: "Silent turn",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          yield* Deferred.await(promptStarted);

          // 15m: observes wake-a -> rearms WITHOUT closing runtimeScope.
          yield* TestClock.adjust("15 minutes");
          assert.equal(yield* Queue.take(inactivityChecks), "rearm");
          assert.equal(runtimeScopeClosedCount, 0);

          // wake-a stays UNREAD, and NEW wake-b arrives -> 30m check MUST rearm (keep runtimeScope open!).
          yield* fs.writeFileString(
            path.join(messagesDir, "wake-b.json"),
            JSON.stringify({ id: "wake-b", priority: "MESSAGE_PRIORITY_HIGH" }),
          );
          yield* TestClock.adjust("15 minutes");
          assert.equal(yield* Queue.take(inactivityChecks), "rearm");
          assert.equal(
            runtimeScopeClosedCount,
            0,
            "runtimeScope must NOT close when new wake-b arrived while old wake-a stayed unread",
          );

          // wake-a STILL unread, wake-b read, NEW transcript RUNNING planner arrives -> 45m MUST rearm!
          yield* fs.writeFileString(
            path.join(messagesDir, "read.json"),
            JSON.stringify({ "wake-b": true }),
          );
          yield* fs.writeFileString(
            path.join(logsDir, "transcript.jsonl"),
            `${JSON.stringify({
              step_index: 2,
              type: "PLANNER_RESPONSE",
              status: "RUNNING",
              content: "Working...",
            })}\n`,
          );
          yield* TestClock.adjust("15 minutes");
          assert.equal(yield* Queue.take(inactivityChecks), "rearm");
          assert.equal(
            runtimeScopeClosedCount,
            0,
            "runtimeScope must NOT close when a new transcript RUNNING planner arrived",
          );

          // No further progress -> 60m check retires cleanly, closes runtimeScope, and releases idle probe.
          yield* TestClock.adjust("15 minutes");
          assert.equal(yield* Queue.take(inactivityChecks), "retired");
          yield* Fiber.join(runFailed);
          yield* worker.drain();
          assert.equal(runtimeScopeClosedCount, 1);
          const providerSessionId = (yield* orchestrator.getThreadProjection(threadId))
            .providerThreads[0]!.providerSessionId!;
          const liveRuntime = Option.getOrUndefined(yield* sessionManager.get(providerSessionId));
          if (liveRuntime !== undefined) {
            assert.isFalse(yield* liveRuntime.hasPendingBackgroundWork!);
          }
        }).pipe(Effect.provide(harnessLayer), Effect.scoped);
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)), Effect.scoped),
  );

  // Round 6 P2:
  // If pending work clears between `hasPendingReply` returning true and the expiry `snapshotPendingReply`
  // read (yielding a trusted empty snapshot), the settlement path must re-verify native outcome &
  // pending reply and settle `completed` instead of spuriously failing with `NATIVE_PENDING_REPLY_TIMEOUT`.
  it.effect(
    "re-verifies and completes cleanly when expiry snapshot confirms pending work cleared",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* checkpointWorkspace("agy-r6-p2-trusted-empty-snapshot");
        const profileDirectory = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-agy-r6-p2-",
        });
        const conversations = path.join(profileDirectory, "antigravity-acp", "conversations");
        const sessionId = "agy-r6-p2-session";
        const messagesDir = path.join(
          profileDirectory,
          "antigravity-acp",
          "brain",
          sessionId,
          ".system_generated",
          "messages",
        );
        yield* fs.makeDirectory(conversations, { recursive: true });
        yield* fs.makeDirectory(messagesDir, { recursive: true });
        const dbPath = path.join(conversations, `${sessionId}.db`);
        const threadId = ThreadId.make("thread:agy-r6-p2");
        const deferredFinalizeSchedules = yield* Queue.unbounded<Duration.Input>();
        const promptSettled = yield* Deferred.make<void>();
        const handles: Array<FakeSessionHandle> = [];
        let expiryRaceInjected = false;
        let hasPendingCalls = 0;
        const selfInvocation = yield* resolveSelfInvocation();

        const adapterLayer = Layer.effect(
          ProviderAdapterRegistry.ProviderAdapterRegistryV2,
          Effect.gen(function* () {
            const continuationRequests =
              yield* ProviderContinuationRequests.ProviderContinuationRequests;
            const host = yield* ProviderHost.ProviderHost;
            const random = yield* SecureRandom.SecureRandom;
            const baseFlavor = makeAntigravityAcpAdapterFlavor({
              instanceId,
              profileDirectory,
              selfInvocation,
              continuationRequests,
              withProcess: (_stop, task) => task,
              defaultModel: Effect.succeed(modelSelection.model),
              makeRuntime: () =>
                makeFakeAcpRuntime({
                  sessionId,
                  onCreated: (handle) => handles.push(handle),
                  onPrompt: (handle) =>
                    Effect.gen(function* () {
                      yield* handle.sendUpdate({
                        sessionUpdate: "tool_call",
                        ...bgCommand,
                        status: "in_progress",
                      });
                      writeSteps(dbPath, [
                        {
                          idx: 0,
                          type: STEP_USER_INPUT,
                          status: STATUS_DONE,
                          payload: Buffer.from("Start"),
                        },
                        {
                          idx: 1,
                          type: STEP_PLANNER_RESPONSE,
                          status: STATUS_DONE,
                          payload: plannerPayload("Started."),
                        },
                      ]);
                      yield* handle.sendUpdate(usage);
                      return { stopReason: "end_turn" as const };
                    }),
                }),
              random,
              fileSystem: fs,
              path,
              host,
            });
            const { hasPendingReplyStatus: _omittedStatus, ...baseFlavorNoPendingStatus } =
              baseFlavor;
            const adapter = yield* AcpAdapterV2.makeAcpAdapterV2({
              instanceId,
              selfInvocation,
              continuationRequests,
              testHooks: {
                afterPromptSettledWithBackgroundWork: () =>
                  Deferred.succeed(promptSettled, undefined).pipe(Effect.asVoid),
                onDeferredFinalizeScheduled: (delay) =>
                  Queue.offer(deferredFinalizeSchedules, delay).pipe(Effect.asVoid),
              },
              flavor: {
                ...baseFlavorNoPendingStatus,
                hasPendingReply: (sid, opts) =>
                  Effect.gen(function* () {
                    hasPendingCalls += 1;
                    const res = yield* baseFlavor.hasPendingReply!(sid, opts);
                    // On the 2nd check (expiry tick at 2m), wake-a is observed unread, then
                    // immediately consumed right before `snapshotPendingReply` runs!
                    if (hasPendingCalls === 2 && res && !expiryRaceInjected) {
                      expiryRaceInjected = true;
                      yield* fs
                        .writeFileString(
                          path.join(messagesDir, "read.json"),
                          JSON.stringify({ "wake-a": true }),
                        )
                        .pipe(Effect.orDie);
                    }
                    return res;
                  }),
              },
            });
            return {
              get: (requestedId) =>
                requestedId === instanceId
                  ? Effect.succeed(adapter)
                  : Effect.fail(
                      new ProviderAdapterRegistry.ProviderAdapterRegistryLookupError({
                        instanceId: requestedId,
                      }),
                    ),
              list: () => Effect.succeed([instanceId]),
            };
          }),
        ).pipe(
          Layer.provide(Layer.mergeAll(IdAllocator.layer, TestProviderHost.layer())),
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );

        const harnessLayer = ProviderReplayHarness.layerWithRegistry(
          { name: "agy-r6-p2" },
          adapterLayer,
          {
            runEffectWorker: false,
            settings: {
              providerInstances: {
                [instanceId]: {
                  driver: ProviderDriverKind.make("antigravity"),
                  enabled: true,
                  config: {},
                },
              },
            },
          },
        );

        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const watch = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
            orchestrator.streamDomainEvents.pipe(
              Stream.filter(predicate),
              Stream.take(1),
              Stream.runDrain,
              Effect.forkScoped({ startImmediately: true }),
            );
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create-r6-p2-thread"),
            threadId,
            projectId: ProjectId.make("project:r6-p2"),
            title: "R6 P2 Trusted Empty Snapshot",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
            createdBy: "user",
            creationSource: "web",
          });
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("r6-p2-turn-1"),
            threadId,
            messageId: MessageId.make("msg:r6-p2-1"),
            text: "Start",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          yield* Deferred.await(promptSettled);
          const handle = handles[0]!;
          const run1 = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;

          yield* fs.writeFileString(
            path.join(messagesDir, "wake-a.json"),
            JSON.stringify({ id: "wake-a", priority: "MESSAGE_PRIORITY_HIGH" }),
          );
          yield* handle.sendUpdate({
            sessionUpdate: "tool_call_update",
            ...bgCommand,
            status: "completed",
            rawOutput: { output: "ok", exit_code: 0 },
          });
          yield* Queue.clear(deferredFinalizeSchedules);
          yield* handle.sendUpdate(usage);
          assert.equal(yield* Queue.take(deferredFinalizeSchedules), "3000 millis");
          const runCompleted = yield* watch(
            (event) =>
              event.type === "run.updated" &&
              event.threadId === threadId &&
              event.payload.id === run1.id &&
              event.payload.status === "completed",
          );
          yield* TestClock.adjust("3 seconds");
          assert.equal(yield* Queue.take(deferredFinalizeSchedules), "2 minutes");

          // At 2m expiry: hasPendingReply returns true, then wake-a clears before snapshot ->
          // trusted empty snapshot triggers re-verification and settles completed!
          yield* TestClock.adjust("2 minutes");
          yield* Fiber.join(runCompleted);
          yield* worker.drain();
          assert.isTrue(expiryRaceInjected);
          assert.equal(
            (yield* orchestrator.getThreadProjection(threadId)).runs[0]!.status,
            "completed",
          );
        }).pipe(Effect.provide(harnessLayer), Effect.scoped);
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)), Effect.scoped),
  );

  // Round 7 P1 (Case 1):
  // When Check 1's initial `snapshotPendingReply` fails/times out (no trusted start baseline),
  // and Check 2 succeeds and observes newly arrived wake B, `retireInactivePrompt` must keep
  // `runtimeScope` open and establish a bounded wait window for B before retiring on Check 3.
  it.effect(
    "keeps runtimeScope alive on inactivity check 2 when initial snapshot timed out and wake B is later observed",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* checkpointWorkspace("agy-r7-p1-initial-snapshot-timeout");
        const profileDirectory = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-agy-r7-p1-snap-",
        });
        const conversations = path.join(profileDirectory, "antigravity-acp", "conversations");
        const sessionId = "agy-r7-p1-snap-session";
        const messagesDir = path.join(
          profileDirectory,
          "antigravity-acp",
          "brain",
          sessionId,
          ".system_generated",
          "messages",
        );
        yield* fs.makeDirectory(conversations, { recursive: true });
        yield* fs.makeDirectory(messagesDir, { recursive: true });
        const dbPath = path.join(conversations, `${sessionId}.db`);
        const threadId = ThreadId.make("thread:agy-r7-p1-snap");
        const promptStarted = yield* Deferred.make<void>();
        const scopeClosed = yield* Deferred.make<void>();
        const snapshotStarts = yield* Queue.unbounded<void>();
        const inactivityChecks = yield* Queue.unbounded<"done" | "rearm" | "retired">();
        let runtimeScopeClosedCount = 0;
        let snapshotCalls = 0;
        const selfInvocation = yield* resolveSelfInvocation();

        const adapterLayer = Layer.effect(
          ProviderAdapterRegistry.ProviderAdapterRegistryV2,
          Effect.gen(function* () {
            const continuationRequests =
              yield* ProviderContinuationRequests.ProviderContinuationRequests;
            const host = yield* ProviderHost.ProviderHost;
            const random = yield* SecureRandom.SecureRandom;
            const baseFlavor = makeAntigravityAcpAdapterFlavor({
              instanceId,
              profileDirectory,
              selfInvocation,
              continuationRequests,
              withProcess: (_stop, task) => task,
              defaultModel: Effect.succeed(modelSelection.model),
              makeRuntime: () =>
                Effect.addFinalizer(() =>
                  Effect.sync(() => {
                    runtimeScopeClosedCount += 1;
                  }).pipe(Effect.andThen(Deferred.succeed(scopeClosed, undefined)), Effect.asVoid),
                ).pipe(
                  Effect.andThen(
                    makeFakeAcpRuntime({
                      sessionId,
                      onPrompt: () =>
                        Effect.gen(function* () {
                          writeSteps(dbPath, [
                            {
                              idx: 0,
                              type: STEP_USER_INPUT,
                              status: STATUS_DONE,
                              payload: Buffer.from("Silent turn"),
                            },
                            {
                              idx: 1,
                              type: STEP_PLANNER_RESPONSE,
                              status: STATUS_DONE,
                              payload: plannerPayload("Initial reply done."),
                            },
                          ]);
                          yield* Deferred.succeed(promptStarted, undefined);
                          yield* Deferred.await(scopeClosed);
                          return { stopReason: "cancelled" as const };
                        }),
                    }),
                  ),
                ),
              random,
              fileSystem: fs,
              path,
              host,
            });
            const adapter = yield* AcpAdapterV2.makeAcpAdapterV2({
              instanceId,
              selfInvocation,
              continuationRequests,
              testHooks: {
                onPromptInactivityCheck: (outcome) =>
                  Queue.offer(inactivityChecks, outcome).pipe(Effect.asVoid),
              },
              flavor: {
                ...baseFlavor,
                snapshotPendingReply: (sid) =>
                  Effect.suspend(() => {
                    snapshotCalls += 1;
                    if (snapshotCalls === 1) {
                      return Queue.offer(snapshotStarts, undefined).pipe(
                        Effect.andThen(Effect.sleep("6 seconds")),
                        Effect.as(undefined),
                      );
                    }
                    return baseFlavor.snapshotPendingReply!(sid);
                  }),
              },
            });
            return {
              get: (requestedId) =>
                requestedId === instanceId
                  ? Effect.succeed(adapter)
                  : Effect.fail(
                      new ProviderAdapterRegistry.ProviderAdapterRegistryLookupError({
                        instanceId: requestedId,
                      }),
                    ),
              list: () => Effect.succeed([instanceId]),
            };
          }),
        ).pipe(
          Layer.provide(Layer.mergeAll(IdAllocator.layer, TestProviderHost.layer())),
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );

        const harnessLayer = ProviderReplayHarness.layerWithRegistry(
          { name: "agy-r7-p1-snap" },
          adapterLayer,
          {
            runEffectWorker: false,
            settings: {
              providerInstances: {
                [instanceId]: {
                  driver: ProviderDriverKind.make("antigravity"),
                  enabled: true,
                  config: {},
                },
              },
            },
          },
        );

        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const sessionManager = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const watch = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
            orchestrator.streamDomainEvents.pipe(
              Stream.filter(predicate),
              Stream.take(1),
              Stream.runDrain,
              Effect.forkScoped({ startImmediately: true }),
            );
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create-r7-p1-snap-thread"),
            threadId,
            projectId: ProjectId.make("project:r7-p1-snap"),
            title: "R7 P1 Initial Snapshot Timeout",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
            createdBy: "user",
            creationSource: "web",
          });
          yield* fs.writeFileString(
            path.join(messagesDir, "wake-a.json"),
            JSON.stringify({ id: "wake-a", priority: "MESSAGE_PRIORITY_HIGH" }),
          );
          const runFailed = yield* watch(
            (event) =>
              event.type === "run.updated" &&
              event.threadId === threadId &&
              event.payload.ordinal === 1 &&
              event.payload.status === "failed",
          );
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("r7-p1-snap-turn-1"),
            threadId,
            messageId: MessageId.make("msg:r7-p1-snap-1"),
            text: "Silent turn",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          yield* Deferred.await(promptStarted);

          // Check 1 (15m): initial snapshot times out at 5s -> rearms without closing Scope.
          yield* TestClock.adjust("15 minutes");
          yield* Queue.take(snapshotStarts);
          yield* TestClock.adjust("5 seconds");
          assert.equal(yield* Queue.take(inactivityChecks), "rearm");
          assert.equal(runtimeScopeClosedCount, 0);

          // wake-a is read and fresh wake-b arrives; Check 2 snapshot succeeds -> MUST rearm!
          yield* fs.writeFileString(
            path.join(messagesDir, "read.json"),
            JSON.stringify({ "wake-a": true }),
          );
          yield* fs.writeFileString(
            path.join(messagesDir, "wake-b.json"),
            JSON.stringify({ id: "wake-b", priority: "MESSAGE_PRIORITY_HIGH" }),
          );
          yield* TestClock.adjust("15 minutes");
          assert.equal(yield* Queue.take(inactivityChecks), "rearm");
          assert.equal(
            runtimeScopeClosedCount,
            0,
            "first trusted snapshot after initial timeout must establish a bounded wait instead of closing runtimeScope",
          );

          // Check 3 (45m): wake-b still stuck with no new work -> retires and closes Scope cleanly.
          yield* TestClock.adjust("15 minutes");
          assert.equal(yield* Queue.take(inactivityChecks), "retired");
          yield* Fiber.join(runFailed);
          yield* worker.drain();
          assert.equal(runtimeScopeClosedCount, 1);
          const providerSessionId = (yield* orchestrator.getThreadProjection(threadId))
            .providerThreads[0]!.providerSessionId!;
          const liveRuntime = Option.getOrUndefined(yield* sessionManager.get(providerSessionId));
          if (liveRuntime !== undefined) {
            assert.isFalse(yield* liveRuntime.hasPendingBackgroundWork!);
          }
        }).pipe(Effect.provide(harnessLayer), Effect.scoped);
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)), Effect.scoped),
  );

  // Round 7 P1 (Case 2):
  // When SQLite is stalled on HIGH SYSTEM_MESSAGE idx 2 (`in_progress/pending_reply`), if a NEW
  // inbox wake B arrives before Check 2, `retireInactivePrompt` must probe inbox, keep
  // `runtimeScope` open for wake B, and retire both stalled idx 2 and wake B cleanly on Check 3.
  it.effect(
    "keeps runtimeScope alive when SQLite stalls on HIGH SYSTEM_MESSAGE idx 2 and a new inbox wake B arrives",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* checkpointWorkspace("agy-r7-p1-stalled-sysmsg-new-wake");
        const profileDirectory = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-agy-r7-p1-stalled-",
        });
        const conversations = path.join(profileDirectory, "antigravity-acp", "conversations");
        const sessionId = "agy-r7-p1-stalled-session";
        const messagesDir = path.join(
          profileDirectory,
          "antigravity-acp",
          "brain",
          sessionId,
          ".system_generated",
          "messages",
        );
        const logsDir = path.join(
          profileDirectory,
          "antigravity-acp",
          "brain",
          sessionId,
          ".system_generated",
          "logs",
        );
        yield* fs.makeDirectory(conversations, { recursive: true });
        yield* fs.makeDirectory(messagesDir, { recursive: true });
        yield* fs.makeDirectory(logsDir, { recursive: true });
        const dbPath = path.join(conversations, `${sessionId}.db`);
        const threadId = ThreadId.make("thread:agy-r7-p1-stalled");
        const promptStarted = yield* Deferred.make<void>();
        const scopeClosed = yield* Deferred.make<void>();
        const inactivityChecks = yield* Queue.unbounded<"done" | "rearm" | "retired">();
        let runtimeScopeClosedCount = 0;
        const selfInvocation = yield* resolveSelfInvocation();

        const adapterLayer = Layer.effect(
          ProviderAdapterRegistry.ProviderAdapterRegistryV2,
          Effect.gen(function* () {
            const continuationRequests =
              yield* ProviderContinuationRequests.ProviderContinuationRequests;
            const adapter = yield* makeAntigravityAdapterV2({
              instanceId,
              profileDirectory,
              selfInvocation,
              continuationRequests,
              testHooks: {
                onPromptInactivityCheck: (outcome) =>
                  Queue.offer(inactivityChecks, outcome).pipe(Effect.asVoid),
              },
              withProcess: (_stop, task) => task,
              defaultModel: Effect.succeed(modelSelection.model),
              makeRuntime: () =>
                Effect.addFinalizer(() =>
                  Effect.sync(() => {
                    runtimeScopeClosedCount += 1;
                  }).pipe(Effect.andThen(Deferred.succeed(scopeClosed, undefined)), Effect.asVoid),
                ).pipe(
                  Effect.andThen(
                    makeFakeAcpRuntime({
                      sessionId,
                      onPrompt: () =>
                        Effect.gen(function* () {
                          writeSteps(dbPath, [
                            {
                              idx: 0,
                              type: STEP_USER_INPUT,
                              status: STATUS_DONE,
                              payload: Buffer.from("Silent turn"),
                            },
                            {
                              idx: 1,
                              type: STEP_PLANNER_RESPONSE,
                              status: STATUS_DONE,
                              payload: plannerPayload("Initial reply done."),
                            },
                            {
                              idx: 2,
                              type: STEP_SYSTEM_MESSAGE,
                              status: STATUS_DONE,
                              payload: Buffer.from("priority=MESSAGE_PRIORITY_HIGH stalled wake"),
                            },
                          ]);
                          yield* fs
                            .writeFileString(
                              path.join(logsDir, "transcript.jsonl"),
                              `${JSON.stringify({
                                step_index: 2,
                                type: "SYSTEM_MESSAGE",
                                status: "DONE",
                                content: "priority=MESSAGE_PRIORITY_HIGH stalled wake",
                              })}\n`,
                            )
                            .pipe(Effect.orDie);
                          yield* Deferred.succeed(promptStarted, undefined);
                          yield* Deferred.await(scopeClosed);
                          return { stopReason: "cancelled" as const };
                        }),
                    }),
                  ),
                ),
            });
            return {
              get: (requestedId) =>
                requestedId === instanceId
                  ? Effect.succeed(adapter)
                  : Effect.fail(
                      new ProviderAdapterRegistry.ProviderAdapterRegistryLookupError({
                        instanceId: requestedId,
                      }),
                    ),
              list: () => Effect.succeed([instanceId]),
            };
          }),
        ).pipe(
          Layer.provide(Layer.mergeAll(IdAllocator.layer, TestProviderHost.layer())),
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );

        const harnessLayer = ProviderReplayHarness.layerWithRegistry(
          { name: "agy-r7-p1-stalled" },
          adapterLayer,
          {
            runEffectWorker: false,
            settings: {
              providerInstances: {
                [instanceId]: {
                  driver: ProviderDriverKind.make("antigravity"),
                  enabled: true,
                  config: {},
                },
              },
            },
          },
        );

        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const sessionManager = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const watch = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
            orchestrator.streamDomainEvents.pipe(
              Stream.filter(predicate),
              Stream.take(1),
              Stream.runDrain,
              Effect.forkScoped({ startImmediately: true }),
            );
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create-r7-p1-stalled-thread"),
            threadId,
            projectId: ProjectId.make("project:r7-p1-stalled"),
            title: "R7 P1 Stalled HIGH SYSTEM_MESSAGE + New Inbox Wake",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
            createdBy: "user",
            creationSource: "web",
          });
          const runFailed = yield* watch(
            (event) =>
              event.type === "run.updated" &&
              event.threadId === threadId &&
              event.payload.ordinal === 1 &&
              event.payload.status === "failed",
          );
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("r7-p1-stalled-turn-1"),
            threadId,
            messageId: MessageId.make("msg:r7-p1-stalled-1"),
            text: "Silent turn",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          yield* Deferred.await(promptStarted);

          // Check 1 (15m): observes new SQLite step idx 2 (in_progress/pending_reply) -> rearms.
          yield* TestClock.adjust("15 minutes");
          assert.equal(yield* Queue.take(inactivityChecks), "rearm");
          assert.equal(runtimeScopeClosedCount, 0);

          // SQLite stays stalled at idx 2, and NEW high-priority inbox wake-b arrives -> Check 2 MUST rearm!
          yield* fs.writeFileString(
            path.join(messagesDir, "wake-b.json"),
            JSON.stringify({ id: "wake-b", priority: "MESSAGE_PRIORITY_HIGH" }),
          );
          yield* TestClock.adjust("15 minutes");
          assert.equal(yield* Queue.take(inactivityChecks), "rearm");
          assert.equal(
            runtimeScopeClosedCount,
            0,
            "runtimeScope must stay alive when new inbox wake-b arrives during stalled SQLite step idx 2",
          );

          // Check 3 (45m): still no progress -> retires cleanly, closes Scope, and releases idle probe.
          yield* TestClock.adjust("15 minutes");
          assert.equal(yield* Queue.take(inactivityChecks), "retired");
          yield* Fiber.join(runFailed);
          yield* worker.drain();
          assert.equal(runtimeScopeClosedCount, 1);
          const providerSessionId = (yield* orchestrator.getThreadProjection(threadId))
            .providerThreads[0]!.providerSessionId!;
          const liveRuntime = Option.getOrUndefined(yield* sessionManager.get(providerSessionId));
          if (liveRuntime !== undefined) {
            assert.isFalse(yield* liveRuntime.hasPendingBackgroundWork!);
          }
        }).pipe(Effect.provide(harnessLayer), Effect.scoped);
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)), Effect.scoped),
  );
});
