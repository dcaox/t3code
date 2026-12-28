// oxlint-disable effecttsgo/node-builtin-import -- Tests construct local SQLite native step logs for checkpoint compaction verification.
import * as NodeSqlite from "node:sqlite";

import { assert, describe, it } from "@effect/vitest";
import { ProviderSessionId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ProviderSetupError } from "@t3tools/contracts/providerSetup";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import {
  ACP_AUTO_RETRY_DELAYS_MS,
  ACP_AUTO_RETRY_MIN_WINDOW_MS,
  ACP_EMPTY_RESPONSE_MAX_RETRIES,
  makeAcpAdapter,
} from "@t3tools/provider-acp/server/adapter";
import {
  acpRequestError,
  acpTransportError,
  defaultAcpInitializeResult,
  makeFakeAcpRuntime,
} from "@t3tools/provider-acp/testing";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import {
  mergePersistentAppContext,
  retiredTaskAppContextKeys,
} from "@t3tools/provider-core/server/appContextDelivery";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as EffectAcpErrors from "effect-acp/errors";

import { makeAntigravityAcpAdapterFlavor, makeAntigravityAdapter } from "./AntigravityAdapter.ts";

const layerSession = AdapterHarness.testLayer();
const SESSION_ID = "dcao-session-1";
const END_TURN = { stopReason: "end_turn" as const };
const AGY_USAGE = { sessionUpdate: "usage_update", used: 9000, size: 1048576 } as const;
const AGY_MODELS = [
  { modelId: "gemini-4-neon", name: "Gemini 4 Neon" },
  { modelId: "gemini-4-flash", name: "Gemini 4 Flash" },
] as const;

const agyConfigOptions = (): ReadonlyArray<EffectAcpSchema.SessionConfigOption> => [
  {
    id: "model",
    name: "Model",
    category: "model",
    type: "select",
    currentValue: "gemini-4-neon",
    options: AGY_MODELS.map((m) => ({ value: m.modelId, name: m.name })),
  },
];

const agyModes = () => ({
  currentModeId: "default",
  availableModes: [
    { id: "default", name: "Default" },
    { id: "auto_edit", name: "Auto edit" },
    { id: "yolo", name: "YOLO" },
  ],
});

const agyModels = () => ({ currentModelId: "gemini-4-neon", availableModels: [...AGY_MODELS] });

const agyInit = () =>
  defaultAcpInitializeResult({
    agentInfo: { name: "Antigravity ACP Server", version: "1.5.11" },
    agentCapabilities: {
      loadSession: true,
      sessionCapabilities: { resume: {} },
      promptCapabilities: { image: true, audio: false, embeddedContext: true },
    },
  });

const USER_INPUT_STEP = 14;
const PLANNER_RESPONSE_STEP = 15;
const ERROR_MESSAGE_STEP = 17;
const CHECKPOINT_STEP = 23;
const STATUS_DONE = 3;
const NETWORK_ISSUE_BANNER_TEXT =
  "There was a network issue connecting to the server, please try again.";

function appendNativeSteps(
  dbPath: string,
  steps: ReadonlyArray<
    readonly [idx: number, stepType: number, status: number, payload?: Uint8Array | string | null]
  >,
) {
  const db = new NodeSqlite.DatabaseSync(dbPath);
  try {
    db.exec(
      "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB);",
    );
    const stmt = db.prepare(
      "INSERT OR REPLACE INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?);",
    );
    for (const [idx, stepType, status, payload] of steps) {
      const encoded =
        typeof payload === "string" ? new TextEncoder().encode(payload) : (payload ?? null);
      stmt.run(idx, stepType, status, encoded);
    }
  } finally {
    db.close();
  }
}

describe("AntigravityDcaoEnhancements", () => {
  it.effect(
    "appends hot-loaded delegate_sender to sessionSystemPromptAppend only when T3 MCP instructions are active",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const random = yield* SecureRandom.SecureRandom;
        const host = yield* ProviderHost.ProviderHost;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-delegate-sender-" });
        const promptsPath = path.join(dir, "runtime-prompts.md");
        const prev = process.env.T3CODE_RUNTIME_PROMPTS_PATH;
        process.env.T3CODE_RUNTIME_PROMPTS_PATH = promptsPath;
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            if (prev === undefined) {
              delete process.env.T3CODE_RUNTIME_PROMPTS_PATH;
            } else {
              process.env.T3CODE_RUNTIME_PROMPTS_PATH = prev;
            }
          }),
        );

        const capturedAppends: Array<string | undefined> = [];
        const stubRuntime = {
          start: () => Effect.die("unused"),
          prompt: () => Effect.die("unused"),
          cancel: Effect.void,
          handleSessionUpdate: () => Effect.void,
          handleReadTextFile: () => Effect.void,
        } as unknown as AcpSessionRuntime.AcpSessionRuntime["Service"];
        const testFlavor = makeAntigravityAcpAdapterFlavor({
          instanceId: ProviderInstanceId.make("antigravity-delegate-sender"),
          random,
          fileSystem: fs,
          path,
          host,
          selfInvocation: undefined as never,
          defaultModel: Effect.succeed("gemini-4-neon"),
          withProcess: (_close, effect) => effect,
          makeRuntime: (runtimeInput) =>
            Effect.sync(() => {
              capturedAppends.push(runtimeInput.sessionSystemPromptAppend);
              return stubRuntime;
            }),
        });
        const baseInput = {
          cwd: dir,
          runtimePolicy: ProviderAdapter.ProviderAdapterRuntimePolicy.make({
            runtimeMode: "full-access",
            interactionMode: "default",
            cwd: dir,
          }),
          mcpServers: [],
          acpMcpServers: [],
          httpMcpServers: [],
          interruptPromptOnCancel: false,
          clientCapabilities: {},
          clientInfo: { name: "t3-code", version: "0.0.0" },
          protocolLogging: {},
          onTermination: () => Effect.void,
        };

        yield* fs.writeFileString(promptsPath, "## delegate_sender\nAntigravity delegate rules\n");
        yield* testFlavor.makeRuntime({
          ...baseInput,
          t3StaticInstructions: "## T3 Code orchestration",
        });
        yield* testFlavor.makeRuntime({ ...baseInput });

        yield* fs.writeFileString(promptsPath, "## delegate_sender\n\n");
        yield* testFlavor.makeRuntime({
          ...baseInput,
          t3StaticInstructions: "## T3 Code orchestration",
        });

        assert.include(
          capturedAppends[0] ?? "",
          "### Delegating tasks\n\nAntigravity delegate rules",
        );
        assert.notInclude(capturedAppends[1] ?? "", "Antigravity delegate rules");
        assert.notInclude(capturedAppends[2] ?? "", "### Delegating tasks");
      }).pipe(Effect.provide(layerSession)),
  );

  it.live(
    "detects SQLite step_type=23 compaction to re-inject persistent anchor while never replaying delivery='current' entries",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const selfInvocation = yield* resolveSelfInvocation();
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-checkpoint-" });
        const profile = path.join(dir, "profile");
        const dbPath = path.join(profile, "antigravity-acp", "conversations", `${SESSION_ID}.db`);
        yield* fs.makeDirectory(path.dirname(dbPath), { recursive: true });
        appendNativeSteps(dbPath, [
          [0, USER_INPUT_STEP, STATUS_DONE],
          [1, PLANNER_RESPONSE_STEP, STATUS_DONE],
        ]);

        const prompts: Array<string> = [];
        const instanceId = ProviderInstanceId.make("antigravity-checkpoint");
        const adapter = yield* makeAcpAdapter({
          instanceId,
          selfInvocation,
          flavor: {
            ...makeAntigravityAcpAdapterFlavor({
              instanceId,
              profileDirectory: profile,
              selfInvocation,
              defaultModel: Effect.succeed("gemini-4-neon"),
              withProcess: (_close, effect) => effect,
              random: yield* SecureRandom.SecureRandom,
              fileSystem: fs,
              path,
              host: yield* ProviderHost.ProviderHost,
              makeRuntime: (runtimeInput) =>
                Effect.gen(function* () {
                  const fake = yield* makeFakeAcpRuntime({
                    initializeResult: agyInit(),
                    sessionId: SESSION_ID,
                    configOptions: agyConfigOptions(),
                    modes: agyModes(),
                    models: agyModels(),
                    onPrompt: (request, _opts, controller) =>
                      Effect.gen(function* () {
                        const text = request.prompt
                          .map((part) => (part.type === "text" ? part.text : ""))
                          .join("\n");
                        prompts.push(text);
                        yield* controller.emitSessionUpdate(AGY_USAGE);
                        yield* controller.emitSessionUpdate({
                          sessionUpdate: "agent_message_chunk",
                          content: { type: "text", text: `Reply ${prompts.length}` },
                        });
                        return END_TURN;
                      }),
                  });
                  yield* Effect.addFinalizer(() => fake.controller.close());
                  return fake.attach(runtimeInput);
                }),
            }),
            autoRetryDelaysMs: [],
          },
        });

        const threadId = ThreadId.make("thread-agy-checkpoint");
        const modelSelection: ModelSelection = { instanceId, model: "gemini-4-neon" };
        const harness = yield* AdapterHarness.open(adapter, {
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-agy-checkpoint"),
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: dir,
        });
        const thread = yield* harness.ensureThread();

        // Turn 1: persistent task anchor + persistent role init anchor + one-shot current entry
        yield* thread.turn("Turn 1", {
          appContext: [
            { key: "t3_current_task_0", text: "ANCHOR_STATE_V1", delivery: "anchor" },
            { key: "t3_role_init", text: "WRITER_INIT_V1", delivery: "anchor" },
            { key: "t3_task_signal", text: "ONESHOT_RESUME", delivery: "current" },
          ],
        });
        assert.include(prompts[0] ?? "", "ANCHOR_STATE_V1");
        assert.include(prompts[0] ?? "", "WRITER_INIT_V1");
        assert.include(prompts[0] ?? "", "ONESHOT_RESUME");

        // Turn 2: no compaction yet -> same anchors deduplicated, new current cue delivered once
        yield* thread.turn("Turn 2", {
          appContext: [
            { key: "t3_current_task_0", text: "ANCHOR_STATE_V1", delivery: "anchor" },
            { key: "t3_role_init", text: "WRITER_INIT_V1", delivery: "anchor" },
            { key: "t3_human_turn", text: "HUMAN_TURN_CUE", delivery: "current" },
          ],
        });
        assert.notInclude(prompts[1] ?? "", "ANCHOR_STATE_V1");
        assert.notInclude(prompts[1] ?? "", "WRITER_INIT_V1");
        assert.notInclude(prompts[1] ?? "", "ONESHOT_RESUME");
        assert.include(prompts[1] ?? "", "HUMAN_TURN_CUE");

        // Native SQLite checkpoint (step_type=23, status=3) lands!
        appendNativeSteps(dbPath, [
          [2, CHECKPOINT_STEP, STATUS_DONE],
          [3, PLANNER_RESPONSE_STEP, STATUS_DONE],
        ]);

        // Turn 3: both task anchor and role_init anchor re-injected after compaction; current entries never replay
        yield* thread.turn("Turn 3 after compaction", {
          appContext: [
            { key: "t3_current_task_0", text: "ANCHOR_STATE_V1", delivery: "anchor" },
            { key: "t3_role_init", text: "WRITER_INIT_V1", delivery: "anchor" },
          ],
        });
        assert.include(prompts[2] ?? "", "ANCHOR_STATE_V1");
        assert.include(prompts[2] ?? "", "WRITER_INIT_V1");
        assert.notInclude(prompts[2] ?? "", "ONESHOT_RESUME");
        assert.notInclude(prompts[2] ?? "", "HUMAN_TURN_CUE");

        // Turn 4: ordinary OFF turn omits task anchor (retiring it) while hot-reloading t3_role_init V2
        yield* thread.turn("Turn 4 OFF + role_init hot-reload", {
          appContext: [
            { key: "t3_role_init", text: "WRITER_INIT_V2", delivery: "anchor" },
            { key: "t3_human_turn", text: "HUMAN_TURN_CUE", delivery: "current" },
          ],
        });
        assert.notInclude(prompts[3] ?? "", "ANCHOR_STATE_V1");
        assert.include(prompts[3] ?? "", "WRITER_INIT_V2");

        // Another compaction lands -> retired task anchor MUST NOT resurrect, while live role_init V2 DOES!
        appendNativeSteps(dbPath, [
          [4, CHECKPOINT_STEP, STATUS_DONE],
          [5, PLANNER_RESPONSE_STEP, STATUS_DONE],
        ]);
        yield* thread.turn("Turn 5 after second compaction", {
          appContext: [
            { key: "t3_role_init", text: "WRITER_INIT_V2", delivery: "anchor" },
            { key: "t3_human_turn", text: "HUMAN_TURN_CUE", delivery: "current" },
          ],
        });
        assert.notInclude(prompts[4] ?? "", "ANCHOR_STATE_V1");
        assert.include(prompts[4] ?? "", "WRITER_INIT_V2");
        assert.include(prompts[4] ?? "", "HUMAN_TURN_CUE");
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "retries transient failures with bounded backoff, reconnects on process crash, fails fast on auth errors, and interrupts immediately on Stop",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const selfInvocation = yield* resolveSelfInvocation();
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-acp-autoretry-" });
        const instanceId = ProviderInstanceId.make("acp-retry-test");
        let runtimeCount = 0;
        let promptAttempts = 0;
        let stopPromptStarted: Deferred.Deferred<void> | undefined;

        const adapter = yield* makeAcpAdapter({
          instanceId,
          selfInvocation,
          flavor: {
            ...makeAntigravityAcpAdapterFlavor({
              instanceId,
              selfInvocation,
              defaultModel: Effect.succeed("gemini-4-neon"),
              withProcess: (_close, effect) => effect,
              random: yield* SecureRandom.SecureRandom,
              fileSystem: fs,
              path,
              host: yield* ProviderHost.ProviderHost,
              makeRuntime: (runtimeInput) =>
                Effect.gen(function* () {
                  runtimeCount += 1;
                  const currentRuntime = runtimeCount;
                  const fake = yield* makeFakeAcpRuntime({
                    initializeResult: agyInit(),
                    sessionId: SESSION_ID,
                    configOptions: agyConfigOptions(),
                    modes: agyModes(),
                    models: agyModels(),
                    onPrompt: (_request, _opts, controller) =>
                      Effect.gen(function* () {
                        promptAttempts += 1;
                        if (promptAttempts === 1) {
                          return yield* Effect.fail(
                            acpRequestError({ code: -32603, message: "503 Service Unavailable" }),
                          );
                        }
                        if (promptAttempts === 2) {
                          yield* controller.emitSessionUpdate(AGY_USAGE);
                          yield* controller.emitSessionUpdate({
                            sessionUpdate: "agent_message_chunk",
                            content: { type: "text", text: "Recovered after 503" },
                          });
                          return END_TURN;
                        }
                        if (promptAttempts === 3 && currentRuntime === 1) {
                          yield* controller.terminate(acpTransportError("process exited"));
                          return yield* Effect.fail(acpTransportError("process exited"));
                        }
                        if (promptAttempts === 4 && currentRuntime === 2) {
                          yield* controller.emitSessionUpdate(AGY_USAGE);
                          yield* controller.emitSessionUpdate({
                            sessionUpdate: "agent_message_chunk",
                            content: { type: "text", text: "Recovered on fresh runtime" },
                          });
                          return END_TURN;
                        }
                        if (promptAttempts === 5) {
                          return yield* Effect.fail(
                            acpRequestError({
                              code: -32603,
                              message: "401 Unauthorized: API key invalid",
                            }),
                          );
                        }
                        if (stopPromptStarted) {
                          yield* Deferred.succeed(stopPromptStarted, undefined);
                        }
                        return yield* Effect.fail(
                          acpRequestError({ code: -32603, message: "503 Service Unavailable" }),
                        );
                      }),
                  });
                  yield* Effect.addFinalizer(() => fake.controller.close());
                  return fake.attach(runtimeInput);
                }),
            }),
            autoRetryDelaysMs: [5_000, 15_000],
          },
        });

        const threadId = ThreadId.make("thread-acp-retry");
        const modelSelection: ModelSelection = { instanceId, model: "gemini-4-neon" };
        const harness = yield* AdapterHarness.open(adapter, {
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-acp-retry"),
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: dir,
        });
        const thread = yield* harness.ensureThread();

        const awaitRetryScheduled = (runId: string) =>
          harness.awaitEventOf(
            "turn_item.updated",
            (event) => event.turnItem.runId === runId && event.turnItem.status === "running",
          );

        // Turn 1: transient 503 -> 5s backoff -> retry succeeds
        const turn1 = yield* thread.startTurn("Turn 1 transient");
        yield* awaitRetryScheduled(turn1.runId);
        const turn1Fiber = yield* Effect.forkChild(turn1.awaitTerminal());
        yield* TestClock.adjust("5 seconds");
        const turn1Terminal = yield* Fiber.join(turn1Fiber);
        assert.equal(turn1Terminal.status, "completed");
        assert.equal(promptAttempts, 2);
        assert.equal(runtimeCount, 1);

        // Turn 2: process crash -> 5s backoff -> fresh runtime #2 reconnects & completes
        const turn2 = yield* thread.startTurn("Turn 2 crash");
        yield* awaitRetryScheduled(turn2.runId);
        const turn2Fiber = yield* Effect.forkChild(turn2.awaitTerminal());
        yield* TestClock.adjust("5 seconds");
        const turn2Terminal = yield* Fiber.join(turn2Fiber);
        assert.equal(turn2Terminal.status, "completed");
        assert.equal(promptAttempts, 4);
        assert.equal(runtimeCount, 2);

        // Turn 3: 401 Unauthorized -> fails fast immediately without advancing TestClock
        const turn3 = yield* thread.turn("Turn 3 auth error");
        assert.equal(turn3.terminal.status, "failed");
        assert.equal(promptAttempts, 5);

        // Turn 4: transient 503 enters 5s backoff -> Stop interrupts immediately (0 clock advance)
        stopPromptStarted = yield* Deferred.make<void>();
        const turn4 = yield* thread.startTurn("Turn 4 interrupt during backoff");
        yield* Deferred.await(stopPromptStarted);
        yield* awaitRetryScheduled(turn4.runId);
        yield* turn4.interrupt();
        const turn4Terminal = yield* turn4.awaitTerminal();
        assert.equal(turn4Terminal.status, "interrupted");
        assert.equal(promptAttempts, 6);
      }).pipe(Effect.provide(layerSession)),
  );

  it.live(
    "preserves persistent appContext (and excludes delivery='current') when SQLite step_type=23 compaction is immediately followed by process crash and reconnect",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const selfInvocation = yield* resolveSelfInvocation();
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-compact-crash-" });
        const profile = path.join(dir, "profile");
        const dbPath = path.join(profile, "antigravity-acp", "conversations", `${SESSION_ID}.db`);
        yield* fs.makeDirectory(path.dirname(dbPath), { recursive: true });
        appendNativeSteps(dbPath, [
          [0, USER_INPUT_STEP, STATUS_DONE],
          [1, PLANNER_RESPONSE_STEP, STATUS_DONE],
        ]);

        const prompts: Array<string> = [];
        let runtimeCount = 0;
        const instanceId = ProviderInstanceId.make("antigravity-compact-crash");
        const adapter = yield* makeAcpAdapter({
          instanceId,
          selfInvocation,
          flavor: {
            ...makeAntigravityAcpAdapterFlavor({
              instanceId,
              profileDirectory: profile,
              selfInvocation,
              defaultModel: Effect.succeed("gemini-4-neon"),
              withProcess: (_close, effect) => effect,
              random: yield* SecureRandom.SecureRandom,
              fileSystem: fs,
              path,
              host: yield* ProviderHost.ProviderHost,
              makeRuntime: (runtimeInput) =>
                Effect.gen(function* () {
                  runtimeCount += 1;
                  const currentRuntime = runtimeCount;
                  const fake = yield* makeFakeAcpRuntime({
                    initializeResult: agyInit(),
                    sessionId: SESSION_ID,
                    configOptions: agyConfigOptions(),
                    modes: agyModes(),
                    models: agyModels(),
                    onPrompt: (request, _opts, controller) =>
                      Effect.gen(function* () {
                        const text = request.prompt
                          .map((part) => (part.type === "text" ? part.text : ""))
                          .join("\n");
                        prompts.push(text);
                        if (prompts.length === 1) {
                          yield* controller.emitSessionUpdate(AGY_USAGE);
                          yield* controller.emitSessionUpdate({
                            sessionUpdate: "agent_message_chunk",
                            content: { type: "text", text: "Turn 1 reply" },
                          });
                          return END_TURN;
                        }
                        if (prompts.length === 2 && currentRuntime === 1) {
                          // Compaction checkpoint lands mid-turn right before the process exits!
                          appendNativeSteps(dbPath, [
                            [2, CHECKPOINT_STEP, STATUS_DONE],
                            [3, PLANNER_RESPONSE_STEP, STATUS_DONE],
                          ]);
                          yield* controller.terminate(acpTransportError("process exited"));
                          return yield* Effect.fail(acpTransportError("process exited"));
                        }
                        yield* controller.emitSessionUpdate(AGY_USAGE);
                        yield* controller.emitSessionUpdate({
                          sessionUpdate: "agent_message_chunk",
                          content: { type: "text", text: "Recovered after compaction crash" },
                        });
                        return END_TURN;
                      }),
                  });
                  yield* Effect.addFinalizer(() => fake.controller.close());
                  return fake.attach(runtimeInput);
                }),
            }),
            autoRetryDelaysMs: [0],
          },
        });

        const threadId = ThreadId.make("thread-agy-compact-crash");
        const modelSelection: ModelSelection = { instanceId, model: "gemini-4-neon" };
        const harness = yield* AdapterHarness.open(adapter, {
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-agy-compact-crash"),
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: dir,
        });
        const thread = yield* harness.ensureThread();

        // Turn 1 establishes persistent anchor + one-shot signal
        yield* thread.turn("Turn 1 setup", {
          appContext: [
            { key: "t3_current_task_0", text: "ANCHOR_BEFORE_CRASH", delivery: "anchor" },
            { key: "t3_task_signal", text: "TRANSIENT_SIGNAL", delivery: "current" },
          ],
        });
        assert.include(prompts[0] ?? "", "ANCHOR_BEFORE_CRASH");

        // Turn 2 triggers step_type=23 compaction + immediate crash -> reconnect recovery prompt
        // MUST re-inject ANCHOR_BEFORE_CRASH and MUST NOT replay TRANSIENT_SIGNAL / HUMAN_CUE.
        const turn2 = yield* thread.turn("Turn 2 compact then crash", {
          appContext: [
            { key: "t3_current_task_0", text: "ANCHOR_BEFORE_CRASH", delivery: "anchor" },
            { key: "t3_human_turn", text: "HUMAN_CUE", delivery: "current" },
          ],
        });
        assert.equal(turn2.terminal.status, "completed");
        assert.equal(runtimeCount, 2);
        assert.equal(prompts.length, 3);
        const recoveryPrompt = prompts[2] ?? "";
        assert.include(recoveryPrompt, "ANCHOR_BEFORE_CRASH");
        assert.notInclude(recoveryPrompt, "TRANSIENT_SIGNAL");
        assert.notInclude(recoveryPrompt, "HUMAN_CUE");
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "replays original user prompt when ACP rejects pre-enqueue (enqueued=false), and sends recovery prompt when crash occurs post-enqueue (enqueued=true)",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const selfInvocation = yield* resolveSelfInvocation();
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-acp-enqueued-" });
        const instanceId = ProviderInstanceId.make("acp-enqueued-test");
        const receivedPrompts: Array<string> = [];
        let runtimeCount = 0;
        let attempt = 0;

        const adapter = yield* makeAcpAdapter({
          instanceId,
          selfInvocation,
          flavor: {
            ...makeAntigravityAcpAdapterFlavor({
              instanceId,
              selfInvocation,
              defaultModel: Effect.succeed("gemini-4-neon"),
              withProcess: (_close, effect) => effect,
              random: yield* SecureRandom.SecureRandom,
              fileSystem: fs,
              path,
              host: yield* ProviderHost.ProviderHost,
              makeRuntime: (runtimeInput) =>
                Effect.gen(function* () {
                  runtimeCount += 1;
                  const fake = yield* makeFakeAcpRuntime({
                    initializeResult: agyInit(),
                    sessionId: SESSION_ID,
                    configOptions: agyConfigOptions(),
                    modes: agyModes(),
                    models: agyModels(),
                    onPrompt: (request, promptOptions, controller) =>
                      Effect.gen(function* () {
                        attempt += 1;
                        const text = request.prompt
                          .map((part) => (part.type === "text" ? part.text : ""))
                          .join("\n");
                        receivedPrompts.push(text);
                        if (attempt === 1) {
                          // Pre-enqueue rejection: protocol closed before queueing the message
                          if (promptOptions?.enqueued !== undefined) {
                            yield* Deferred.succeed(promptOptions.enqueued, false);
                          }
                          yield* controller.terminate(acpTransportError("Output queue closed"));
                          return yield* Effect.fail(acpTransportError("Output queue closed"));
                        }
                        if (attempt === 2) {
                          yield* controller.emitSessionUpdate(AGY_USAGE);
                          yield* controller.emitSessionUpdate({
                            sessionUpdate: "agent_message_chunk",
                            content: { type: "text", text: "Replayed original turn" },
                          });
                          return END_TURN;
                        }
                        if (attempt === 3) {
                          // Post-enqueue crash: message was queued on wire before process exited
                          if (promptOptions?.enqueued !== undefined) {
                            yield* Deferred.succeed(promptOptions.enqueued, true);
                          }
                          yield* controller.terminate(acpTransportError("process exited"));
                          return yield* Effect.fail(acpTransportError("process exited"));
                        }
                        yield* controller.emitSessionUpdate(AGY_USAGE);
                        yield* controller.emitSessionUpdate({
                          sessionUpdate: "agent_message_chunk",
                          content: { type: "text", text: "Continued post-enqueue turn" },
                        });
                        return END_TURN;
                      }),
                  });
                  yield* Effect.addFinalizer(() => fake.controller.close());
                  return fake.attach(runtimeInput);
                }),
            }),
            autoRetryDelaysMs: [0],
          },
        });

        const threadId = ThreadId.make("thread-acp-enqueued");
        const modelSelection: ModelSelection = { instanceId, model: "gemini-4-neon" };
        const harness = yield* AdapterHarness.open(adapter, {
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-acp-enqueued"),
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: dir,
        });
        const thread = yield* harness.ensureThread();

        // Turn 1: pre-enqueue failure -> MUST replay exact original user request verbatim
        const turn1 = yield* thread.turn("ORIGINAL_PRE_ENQUEUE_REQUEST");
        assert.equal(turn1.terminal.status, "completed");
        assert.equal(runtimeCount, 2);
        assert.include(receivedPrompts[1] ?? "", "ORIGINAL_PRE_ENQUEUE_REQUEST");
        assert.notInclude(receivedPrompts[1] ?? "", "interrupted by a transient error");

        // Turn 2: post-enqueue crash -> MUST NOT replay original user request blindly; sends recovery prompt
        const turn2 = yield* thread.turn("POST_ENQUEUE_SIDE_EFFECT_REQUEST");
        assert.equal(turn2.terminal.status, "completed");
        assert.equal(runtimeCount, 3);
        assert.include(receivedPrompts[3] ?? "", "interrupted by a transient error");
        assert.notInclude(receivedPrompts[3] ?? "", "POST_ENQUEUE_SIDE_EFFECT_REQUEST");
      }).pipe(Effect.provide(layerSession)),
  );

  it.live(
    "retries transient Antigravity authenticate 'No browser is available here' when stored OAuth token exists, fails fast when signed out, and only triggers onAuthRequired when retries exhaust",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const selfInvocation = yield* resolveSelfInvocation();
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-open-retry-" });
        const noBrowserAuthErr = new EffectAcpErrors.AcpRequestError({
          code: -32603,
          method: "authenticate",
          errorMessage:
            "No browser is available here (this is a remote (SSH) session, so the browser's sign-in redirect can't reach this machine).",
        });

        // Case 1: Stored antigravity-oauth-token exists -> attempt #1 fails authenticate, attempt #2 succeeds, onAuthRequired=0.
        const signedInProfile = path.join(dir, "profile-signed-in");
        yield* fs.makeDirectory(path.join(signedInProfile, "antigravity-acp"), { recursive: true });
        yield* fs.writeFileString(
          path.join(signedInProfile, "antigravity-acp", "antigravity-oauth-token"),
          "stored-oauth-token-bytes",
        );
        let signedInAttempts = 0;
        let signedInAuthRequiredCalls = 0;
        const signedInInstanceId = ProviderInstanceId.make("antigravity-open-retry-ok");
        const signedInAdapter = yield* makeAntigravityAdapter({
          instanceId: signedInInstanceId,
          selfInvocation,
          profileDirectory: signedInProfile,
          openSessionRetryDelaysMs: [1, 1],
          onAuthRequired: Effect.sync(() => {
            signedInAuthRequiredCalls += 1;
          }),
          withProcess: (_stop, task) => task,
          defaultModel: Effect.succeed("gemini-4-neon"),
          makeRuntime: (runtimeInput) =>
            Effect.gen(function* () {
              signedInAttempts += 1;
              if (signedInAttempts === 1) {
                return yield* Effect.fail(noBrowserAuthErr);
              }
              const fake = yield* makeFakeAcpRuntime({
                sessionId: SESSION_ID,
                initializeResult: defaultAcpInitializeResult({
                  agentInfo: { name: "antigravity", version: "1.5.42" },
                }),
                configOptions: agyConfigOptions(),
                models: AGY_MODELS,
                onPrompt: () => Effect.succeed(END_TURN),
              });
              yield* Effect.addFinalizer(() => fake.controller.close());
              return fake.attach(runtimeInput);
            }),
        });
        const harness = yield* AdapterHarness.open(signedInAdapter, {
          threadId: ThreadId.make("thread-open-retry-ok"),
          providerSessionId: ProviderSessionId.make("provider-session-open-retry-ok"),
          modelSelection: { instanceId: signedInInstanceId, model: "gemini-4-neon" },
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: dir,
        });
        assert.isDefined(harness.session);
        assert.equal(signedInAttempts, 2);
        assert.equal(signedInAuthRequiredCalls, 0);

        // Case 2: No stored token on disk -> fails fast on attempt #1 (0 retries) and fires onAuthRequired once.
        const signedOutProfile = path.join(dir, "profile-signed-out");
        yield* fs.makeDirectory(path.join(signedOutProfile, "antigravity-acp"), {
          recursive: true,
        });
        let signedOutAttempts = 0;
        let signedOutAuthRequiredCalls = 0;
        const signedOutInstanceId = ProviderInstanceId.make("antigravity-open-retry-signed-out");
        const signedOutAdapter = yield* makeAntigravityAdapter({
          instanceId: signedOutInstanceId,
          selfInvocation,
          profileDirectory: signedOutProfile,
          openSessionRetryDelaysMs: [1, 1],
          onAuthRequired: Effect.sync(() => {
            signedOutAuthRequiredCalls += 1;
          }),
          withProcess: (_stop, task) => task,
          defaultModel: Effect.succeed("gemini-4-neon"),
          makeRuntime: () =>
            Effect.sync(() => {
              signedOutAttempts += 1;
            }).pipe(Effect.andThen(Effect.fail(noBrowserAuthErr))),
        });
        const signedOutErr = yield* signedOutAdapter
          .openSession({
            threadId: ThreadId.make("thread-open-retry-signed-out"),
            providerSessionId: ProviderSessionId.make("provider-session-open-retry-signed-out"),
            modelSelection: { instanceId: signedOutInstanceId, model: "gemini-4-neon" },
            runtimePolicy: ProviderAdapter.ProviderAdapterRuntimePolicy.make({
              runtimeMode: "full-access",
              interactionMode: "default",
              cwd: dir,
            }),
            cwd: dir,
          })
          .pipe(Effect.flip);
        assert.equal(signedOutErr._tag, "ProviderAdapterOpenSessionError");
        assert.equal(signedOutAttempts, 1);
        assert.equal(signedOutAuthRequiredCalls, 1);

        // Case 3: Stored token exists, but every attempt fails -> exhausts all 1 + 2 attempts, then fires onAuthRequired once.
        let exhaustedAttempts = 0;
        let exhaustedAuthRequiredCalls = 0;
        const exhaustedInstanceId = ProviderInstanceId.make("antigravity-open-retry-exhausted");
        const exhaustedAdapter = yield* makeAntigravityAdapter({
          instanceId: exhaustedInstanceId,
          selfInvocation,
          profileDirectory: signedInProfile,
          openSessionRetryDelaysMs: [1, 1],
          onAuthRequired: Effect.sync(() => {
            exhaustedAuthRequiredCalls += 1;
          }),
          withProcess: (_stop, task) => task,
          defaultModel: Effect.succeed("gemini-4-neon"),
          makeRuntime: () =>
            Effect.sync(() => {
              exhaustedAttempts += 1;
            }).pipe(Effect.andThen(Effect.fail(noBrowserAuthErr))),
        });
        const exhaustedErr = yield* exhaustedAdapter
          .openSession({
            threadId: ThreadId.make("thread-open-retry-exhausted"),
            providerSessionId: ProviderSessionId.make("provider-session-open-retry-exhausted"),
            modelSelection: { instanceId: exhaustedInstanceId, model: "gemini-4-neon" },
            runtimePolicy: ProviderAdapter.ProviderAdapterRuntimePolicy.make({
              runtimeMode: "full-access",
              interactionMode: "default",
              cwd: dir,
            }),
            cwd: dir,
          })
          .pipe(Effect.flip);
        assert.equal(exhaustedErr._tag, "ProviderAdapterOpenSessionError");
        assert.equal(exhaustedAttempts, 3);
        assert.equal(exhaustedAuthRequiredCalls, 1);

        // Case 4 (Astra P1-3): Unified login account (`antigravity-oauth-token-unified` + session marker) retries cleanly.
        const unifiedProfile = path.join(dir, "profile-unified");
        yield* fs.makeDirectory(path.join(unifiedProfile, "antigravity-acp"), { recursive: true });
        yield* fs.writeFileString(
          path.join(unifiedProfile, "antigravity-acp", "antigravity-oauth-token-unified-session"),
          "1",
        );
        yield* fs.writeFileString(
          path.join(unifiedProfile, "antigravity-acp", "antigravity-oauth-token-unified"),
          "unified-oauth-token-bytes",
        );
        let unifiedAttempts = 0;
        let unifiedAuthRequired = 0;
        const unifiedInstanceId = ProviderInstanceId.make("antigravity-open-retry-unified");
        const unifiedAdapter = yield* makeAntigravityAdapter({
          instanceId: unifiedInstanceId,
          selfInvocation,
          profileDirectory: unifiedProfile,
          processEnvironment: { AGY_UNIFIED_LOGIN: "1" },
          openSessionRetryDelaysMs: [1, 1],
          onAuthRequired: Effect.sync(() => {
            unifiedAuthRequired += 1;
          }),
          withProcess: (_stop, task) => task,
          defaultModel: Effect.succeed("gemini-4-neon"),
          makeRuntime: (runtimeInput) =>
            Effect.gen(function* () {
              unifiedAttempts += 1;
              if (unifiedAttempts === 1) {
                return yield* Effect.fail(noBrowserAuthErr);
              }
              const fake = yield* makeFakeAcpRuntime({
                sessionId: SESSION_ID,
                initializeResult: defaultAcpInitializeResult({
                  agentInfo: { name: "antigravity", version: "1.5.42" },
                }),
                configOptions: agyConfigOptions(),
                models: AGY_MODELS,
                onPrompt: () => Effect.succeed(END_TURN),
              });
              yield* Effect.addFinalizer(() => fake.controller.close());
              return fake.attach(runtimeInput);
            }),
        });
        const unifiedHarness = yield* AdapterHarness.open(unifiedAdapter, {
          threadId: ThreadId.make("thread-open-retry-unified"),
          providerSessionId: ProviderSessionId.make("provider-session-open-retry-unified"),
          modelSelection: { instanceId: unifiedInstanceId, model: "gemini-4-neon" },
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: dir,
        });
        assert.isDefined(unifiedHarness.session);
        assert.equal(unifiedAttempts, 2);
        assert.equal(unifiedAuthRequired, 0);

        // Case 5 (Astra P1-2): Failed startup attempt that fires `onTermination` must NOT poison the healthy retry's `runtimeRestartRequired`.
        let p12RuntimeCount = 0;
        const p12InstanceId = ProviderInstanceId.make("antigravity-open-retry-p12");
        const p12Adapter = yield* makeAntigravityAdapter({
          instanceId: p12InstanceId,
          selfInvocation,
          profileDirectory: signedInProfile,
          openSessionRetryDelaysMs: [1, 1],
          withProcess: (_stop, task) => task,
          defaultModel: Effect.succeed("gemini-4-neon"),
          makeRuntime: (runtimeInput) =>
            Effect.gen(function* () {
              p12RuntimeCount += 1;
              const current = p12RuntimeCount;
              const fake = yield* makeFakeAcpRuntime({
                sessionId: SESSION_ID,
                initializeResult: defaultAcpInitializeResult({
                  agentInfo: { name: "antigravity", version: "1.5.42" },
                }),
                configOptions: agyConfigOptions(),
                models: AGY_MODELS,
                onPrompt: () => Effect.succeed(END_TURN),
              });
              yield* Effect.addFinalizer(() => fake.controller.close());
              const attached = fake.attach(runtimeInput);
              if (current === 1) {
                return {
                  ...attached,
                  start: () =>
                    fake.controller
                      .terminate(acpTransportError("process exited during start"))
                      .pipe(Effect.andThen(Effect.fail(acpTransportError("process exited")))),
                };
              }
              return attached;
            }),
        });
        const p12Harness = yield* AdapterHarness.open(p12Adapter, {
          threadId: ThreadId.make("thread-open-retry-p12"),
          providerSessionId: ProviderSessionId.make("provider-session-open-retry-p12"),
          modelSelection: { instanceId: p12InstanceId, model: "gemini-4-neon" },
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: dir,
        });
        // Resuming the already-active session must reuse process #2 (NOT spawn process #3).
        const p12Thread = yield* p12Harness.ensureThread();
        const p12Turn = yield* p12Thread.turn("verify no spurious restart");
        assert.equal(p12Turn.terminal.status, "completed");
        assert.equal(p12RuntimeCount, 2);

        // Case 6 (Astra P1-4): Post-crash `restartAcpRuntime` + `activateSession` implicit `authenticate` failure retries cleanly.
        let p14RuntimeCount = 0;
        let p14ResumeCalls = 0;
        let p14AuthRequired = 0;
        let p14FirstController:
          | Awaited<Effect.Effect.Success<ReturnType<typeof makeFakeAcpRuntime>>>["controller"]
          | undefined;
        const p14InstanceId = ProviderInstanceId.make("antigravity-open-retry-p14");
        const p14Adapter = yield* makeAntigravityAdapter({
          instanceId: p14InstanceId,
          selfInvocation,
          profileDirectory: signedInProfile,
          openSessionRetryDelaysMs: [1, 1],
          onAuthRequired: Effect.sync(() => {
            p14AuthRequired += 1;
          }),
          withProcess: (_stop, task) => task,
          defaultModel: Effect.succeed("gemini-4-neon"),
          makeRuntime: (runtimeInput) =>
            Effect.gen(function* () {
              p14RuntimeCount += 1;
              const current = p14RuntimeCount;
              const fake = yield* makeFakeAcpRuntime({
                sessionId: SESSION_ID,
                initializeResult: defaultAcpInitializeResult({
                  agentInfo: { name: "antigravity", version: "1.5.42" },
                  agentCapabilities: {
                    sessionCapabilities: { resume: {} },
                  },
                }),
                configOptions: agyConfigOptions(),
                models: AGY_MODELS,
                onPrompt: () => Effect.succeed(END_TURN),
              });
              if (current === 1) {
                p14FirstController = fake.controller;
              }
              yield* Effect.addFinalizer(() => fake.controller.close());
              const attached = fake.attach(runtimeInput);
              if (current === 2) {
                return {
                  ...attached,
                  resumeSession: () =>
                    Effect.sync(() => {
                      p14ResumeCalls += 1;
                    }).pipe(Effect.andThen(Effect.fail(noBrowserAuthErr))),
                };
              }
              return attached;
            }),
        });
        const p14Harness = yield* AdapterHarness.open(p14Adapter, {
          threadId: ThreadId.make("thread-open-retry-p14"),
          providerSessionId: ProviderSessionId.make("provider-session-open-retry-p14"),
          modelSelection: { instanceId: p14InstanceId, model: "gemini-4-neon" },
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: dir,
        });
        const p14Thread = yield* p14Harness.ensureThread();
        // Crash process #1 -> forces `restartRuntimeAfterTeardownIfRequired` + `activateSession`.
        yield* p14FirstController!.terminate(acpTransportError("unexpected process exit"));
        // Next turn resumes on process #2 (fails implicit authenticate) -> retries on process #3 and succeeds!
        const p14Turn = yield* p14Thread.turn("continue after crash");
        assert.equal(p14Turn.terminal.status, "completed");
        assert.equal(p14ResumeCalls, 1);
        assert.equal(p14RuntimeCount, 3);
        assert.equal(p14AuthRequired, 0);
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "retires disabled t3_role_init / t3_role_init_* anchors cleanly across compaction and steer-retry merge (Astra P1-3)",
    () =>
      Effect.sync(() => {
        const prev = [
          { key: "t3_current_task_0", text: "TASK_V1", delivery: "anchor" as const },
          { key: "t3_role_init", text: "ROLE_CHUNK_0", delivery: "anchor" as const },
          { key: "t3_role_init_1", text: "ROLE_CHUNK_1", delivery: "anchor" as const },
          { key: "custom_other", text: "KEEP_ME", delivery: "anchor" as const },
        ];
        // Shrinking from 2 role chunks to 1 retires t3_role_init_1 only.
        const shrunk = [
          { key: "t3_current_task_0", text: "TASK_V1", delivery: "anchor" as const },
          { key: "t3_role_init", text: "ROLE_SHORT", delivery: "anchor" as const },
        ];
        assert.deepEqual(
          retiredTaskAppContextKeys(
            prev.map((e) => e.key),
            shrunk,
          ),
          ["t3_role_init_1"],
        );
        const mergedShrunk = mergePersistentAppContext(prev, shrunk);
        assert.deepEqual(
          mergedShrunk.map((e) => e.key),
          ["t3_current_task_0", "t3_role_init", "custom_other"],
        );
        assert.equal(mergedShrunk.find((e) => e.key === "t3_role_init")?.text, "ROLE_SHORT");

        // Disabling role slot completely omits t3_role_init -> retires both chunks and prevents resurrection.
        const disabled = [
          { key: "t3_current_task_0", text: "TASK_V1", delivery: "anchor" as const },
        ];
        assert.deepEqual(
          retiredTaskAppContextKeys(
            prev.map((e) => e.key),
            disabled,
          ),
          ["t3_role_init", "t3_role_init_1"],
        );
        const mergedDisabled = mergePersistentAppContext(prev, disabled);
        assert.deepEqual(
          mergedDisabled.map((e) => e.key),
          ["t3_current_task_0", "custom_other"],
        );
      }),
  );

  it.effect(
    "delivers t3_role_init on absolute-path-prefixed ACP turns while still skipping genuine slash commands",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const selfInvocation = yield* resolveSelfInvocation();
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-acp-abspath-" });
        const instanceId = ProviderInstanceId.make("acp-abspath-test");
        const receivedPrompts: Array<string> = [];

        const adapter = yield* makeAcpAdapter({
          instanceId,
          selfInvocation,
          flavor: makeAntigravityAcpAdapterFlavor({
            instanceId,
            selfInvocation,
            defaultModel: Effect.succeed("gemini-4-neon"),
            withProcess: (_close, effect) => effect,
            random: yield* SecureRandom.SecureRandom,
            fileSystem: fs,
            path,
            host: yield* ProviderHost.ProviderHost,
            makeRuntime: (runtimeInput) =>
              Effect.gen(function* () {
                const fake = yield* makeFakeAcpRuntime({
                  initializeResult: agyInit(),
                  sessionId: SESSION_ID,
                  configOptions: agyConfigOptions(),
                  modes: agyModes(),
                  models: agyModels(),
                  onPrompt: (request, _promptOptions, controller) =>
                    Effect.gen(function* () {
                      receivedPrompts.push(
                        request.prompt
                          .map((part) => (part.type === "text" ? part.text : ""))
                          .join("\n"),
                      );
                      yield* controller.emitSessionUpdate(AGY_USAGE);
                      yield* controller.emitSessionUpdate({
                        sessionUpdate: "agent_message_chunk",
                        content: { type: "text", text: "ok" },
                      });
                      return END_TURN;
                    }),
                });
                yield* Effect.addFinalizer(() => fake.controller.close());
                return fake.attach(runtimeInput);
              }),
          }),
        });

        const harness = yield* AdapterHarness.open(adapter, {
          threadId: ThreadId.make("thread-acp-abspath"),
          providerSessionId: ProviderSessionId.make("provider-session-acp-abspath"),
          modelSelection: { instanceId, model: "gemini-4-neon" },
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: dir,
        });
        const thread = yield* harness.ensureThread();

        // Turn 1: leading absolute path is NOT a slash command -> delivers t3_role_init.
        yield* thread.turn("/home/user/project/test.ts 请审查这个文件", {
          appContext: [{ key: "t3_role_init", text: "ROLE_ANCHOR_ACP", delivery: "anchor" }],
        });
        assert.include(receivedPrompts[0] ?? "", "ROLE_ANCHOR_ACP");

        // Turn 2: genuine slash command `/help` skips appContext delivery.
        yield* thread.turn("/help", {
          appContext: [{ key: "t3_role_init", text: "ROLE_ANCHOR_ACP_V2", delivery: "anchor" }],
        });
        assert.notInclude(receivedPrompts[1] ?? "", "ROLE_ANCHOR_ACP_V2");
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "recovers Antigravity network-issue banner across multi-hour progressive backoff without duplicating user bubbles or dead-looping on banner text",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const selfInvocation = yield* resolveSelfInvocation();
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-12h-recover-" });
        const profile = path.join(dir, "profile");
        const dbPath = path.join(profile, "antigravity-acp", "conversations", `${SESSION_ID}.db`);
        yield* fs.makeDirectory(path.dirname(dbPath), { recursive: true });
        let nextStepIdx = 0;
        const pushStep = (stepType: number, payload?: string) => {
          appendNativeSteps(dbPath, [[nextStepIdx++, stepType, STATUS_DONE, payload]]);
        };

        let runtimeCount = 0;
        let promptAttempts = 0;
        const failedAttemptsBeforeRecovery = 10; // 5s -> 15s -> 30s -> 1m -> 2m -> 5m -> 10m -> 15m -> 30m -> 30m (1h33m50s)
        const instanceId = ProviderInstanceId.make("antigravity-12h-recover");
        const adapter = yield* makeAntigravityAdapter({
          instanceId,
          selfInvocation,
          profileDirectory: profile,
          withProcess: (_stop, task) => task,
          defaultModel: Effect.succeed("gemini-4-neon"),
          makeRuntime: (runtimeInput) =>
            Effect.gen(function* () {
              runtimeCount += 1;
              const fake = yield* makeFakeAcpRuntime({
                initializeResult: agyInit(),
                sessionId: SESSION_ID,
                configOptions: agyConfigOptions(),
                modes: agyModes(),
                models: agyModels(),
                onPrompt: (_request, _opts, controller) =>
                  Effect.gen(function* () {
                    promptAttempts += 1;
                    pushStep(USER_INPUT_STEP, "prompt");
                    if (promptAttempts === 1) {
                      pushStep(PLANNER_RESPONSE_STEP, "partial work");
                    }
                    if (promptAttempts <= failedAttemptsBeforeRecovery) {
                      yield* controller.emitSessionUpdate({
                        sessionUpdate: "agent_message_chunk",
                        content: { type: "text", text: NETWORK_ISSUE_BANNER_TEXT },
                      });
                      pushStep(ERROR_MESSAGE_STEP, NETWORK_ISSUE_BANNER_TEXT);
                      return END_TURN;
                    }
                    pushStep(PLANNER_RESPONSE_STEP, "Recovered after outage");
                    yield* controller.emitSessionUpdate(AGY_USAGE);
                    yield* controller.emitSessionUpdate({
                      sessionUpdate: "agent_message_chunk",
                      content: { type: "text", text: "Recovered after multi-hour outage" },
                    });
                    return END_TURN;
                  }),
              });
              yield* Effect.addFinalizer(() => fake.controller.close());
              return fake.attach(runtimeInput);
            }),
        });

        const harness = yield* AdapterHarness.open(adapter, {
          threadId: ThreadId.make("thread-agy-12h-recover"),
          providerSessionId: ProviderSessionId.make("provider-session-agy-12h-recover"),
          modelSelection: { instanceId, model: "gemini-4-neon" },
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: dir,
        });
        const thread = yield* harness.ensureThread();
        const turn = yield* thread.startTurn("Run long overnight job");
        const terminalFiber = yield* Effect.forkChild(turn.awaitTerminal());

        const observedRetries: Array<{
          readonly attempt: number;
          readonly maxAttempts: number | null;
          readonly retryDelayMs: number | null;
        }> = [];
        for (let i = 0; i < failedAttemptsBeforeRecovery; i += 1) {
          const expectedAttempt = i + 1;
          const retryEvent = yield* harness.awaitEventOf(
            "turn_item.updated",
            (event) =>
              event.turnItem.runId === turn.runId &&
              event.turnItem.type === "error" &&
              event.turnItem.status === "running" &&
              event.turnItem.retry?.attempt === expectedAttempt,
          );
          const retry =
            retryEvent.turnItem.type === "error" ? retryEvent.turnItem.retry : undefined;
          assert.isDefined(retry);
          observedRetries.push(retry!);
          assert.equal(retry!.maxAttempts, ACP_AUTO_RETRY_DELAYS_MS.length);
          assert.equal(retry!.retryDelayMs, ACP_AUTO_RETRY_DELAYS_MS[i]);
          yield* TestClock.adjust(ACP_AUTO_RETRY_DELAYS_MS[i]!);
        }

        const terminal = yield* Fiber.join(terminalFiber);
        assert.equal(terminal.status, "completed");
        assert.equal(promptAttempts, failedAttemptsBeforeRecovery + 1);
        assert.equal(observedRetries.length, failedAttemptsBeforeRecovery);
        // Idle runtime recycling kicks in from attempt #3 onward to clear stale HTTP/2 pools.
        assert.isAbove(runtimeCount, 1);

        // No duplicate user_message bubbles emitted during automatic recovery.
        const userMessages = harness
          .events()
          .filter(
            (event) => event.type === "turn_item.updated" && event.turnItem.type === "user_message",
          );
        assert.equal(userMessages.length, 0);
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "exhausts the full >= 12h default backoff schedule before failing when the outage never recovers",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const selfInvocation = yield* resolveSelfInvocation();
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-12h-exhaust-" });
        const profile = path.join(dir, "profile");
        const dbPath = path.join(profile, "antigravity-acp", "conversations", `${SESSION_ID}.db`);
        yield* fs.makeDirectory(path.dirname(dbPath), { recursive: true });
        let nextStepIdx = 0;
        const pushStep = (stepType: number, payload?: string) => {
          appendNativeSteps(dbPath, [[nextStepIdx++, stepType, STATUS_DONE, payload]]);
        };

        let promptAttempts = 0;
        const instanceId = ProviderInstanceId.make("antigravity-12h-exhaust");
        const adapter = yield* makeAntigravityAdapter({
          instanceId,
          selfInvocation,
          profileDirectory: profile,
          withProcess: (_stop, task) => task,
          defaultModel: Effect.succeed("gemini-4-neon"),
          makeRuntime: (runtimeInput) =>
            Effect.gen(function* () {
              const fake = yield* makeFakeAcpRuntime({
                initializeResult: agyInit(),
                sessionId: SESSION_ID,
                configOptions: agyConfigOptions(),
                modes: agyModes(),
                models: agyModels(),
                onPrompt: () =>
                  Effect.sync(() => {
                    promptAttempts += 1;
                    pushStep(USER_INPUT_STEP, "prompt");
                    pushStep(ERROR_MESSAGE_STEP, NETWORK_ISSUE_BANNER_TEXT);
                    return END_TURN;
                  }),
              });
              yield* Effect.addFinalizer(() => fake.controller.close());
              return fake.attach(runtimeInput);
            }),
        });

        const harness = yield* AdapterHarness.open(adapter, {
          threadId: ThreadId.make("thread-agy-12h-exhaust"),
          providerSessionId: ProviderSessionId.make("provider-session-agy-12h-exhaust"),
          modelSelection: { instanceId, model: "gemini-4-neon" },
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: dir,
        });
        const thread = yield* harness.ensureThread();
        const turn = yield* thread.startTurn("Never recovers");
        const terminalFiber = yield* Effect.forkChild(turn.awaitTerminal());

        let totalWaitedMs = 0;
        for (let i = 0; i < ACP_AUTO_RETRY_DELAYS_MS.length; i += 1) {
          const expectedAttempt = i + 1;
          yield* harness.awaitEventOf(
            "turn_item.updated",
            (event) =>
              event.turnItem.runId === turn.runId &&
              event.turnItem.type === "error" &&
              event.turnItem.status === "running" &&
              event.turnItem.retry?.attempt === expectedAttempt,
          );
          const delayMs = ACP_AUTO_RETRY_DELAYS_MS[i]!;
          totalWaitedMs += delayMs;
          yield* TestClock.adjust(delayMs);
        }

        const terminal = yield* Fiber.join(terminalFiber);
        assert.equal(terminal.status, "failed");
        assert.equal(terminal.failure?.code, "NETWORK_ERROR");
        assert.equal(terminal.failure?.retryable, true);
        assert.equal(promptAttempts, ACP_AUTO_RETRY_DELAYS_MS.length + 1);
        assert.isAtLeast(totalWaitedMs, ACP_AUTO_RETRY_MIN_WINDOW_MS);
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "resets backoff counter after real tool progress and keeps blank-reply retries capped independently of the 12h network schedule",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const selfInvocation = yield* resolveSelfInvocation();
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-reset-cap-" });
        const profile = path.join(dir, "profile");
        const dbPath = path.join(profile, "antigravity-acp", "conversations", `${SESSION_ID}.db`);
        yield* fs.makeDirectory(path.dirname(dbPath), { recursive: true });
        let nextStepIdx = 0;
        const pushStep = (stepType: number, payload?: string) => {
          appendNativeSteps(dbPath, [[nextStepIdx++, stepType, STATUS_DONE, payload]]);
        };

        // Part A: 2 transient errors -> 3rd attempt makes real tool_call progress -> another transient error
        // must reset back to attempt #1 (5s), NOT continue at attempt #3 (30s).
        let partAAttempts = 0;
        const instanceA = ProviderInstanceId.make("antigravity-reset-progress");
        const adapterA = yield* makeAntigravityAdapter({
          instanceId: instanceA,
          selfInvocation,
          profileDirectory: profile,
          withProcess: (_stop, task) => task,
          defaultModel: Effect.succeed("gemini-4-neon"),
          makeRuntime: (runtimeInput) =>
            Effect.gen(function* () {
              const fake = yield* makeFakeAcpRuntime({
                initializeResult: agyInit(),
                sessionId: SESSION_ID,
                configOptions: agyConfigOptions(),
                modes: agyModes(),
                models: agyModels(),
                onPrompt: (_request, _opts, controller) =>
                  Effect.gen(function* () {
                    partAAttempts += 1;
                    pushStep(USER_INPUT_STEP, "prompt");
                    if (partAAttempts === 1 || partAAttempts === 2) {
                      pushStep(ERROR_MESSAGE_STEP, NETWORK_ISSUE_BANNER_TEXT);
                      return END_TURN;
                    }
                    if (partAAttempts === 3) {
                      // Real model progress: tool call succeeds, then a later network drop hits.
                      yield* controller.emitSessionUpdate({
                        sessionUpdate: "tool_call",
                        toolCallId: "call_progress_1",
                        title: "Read file",
                        kind: "read",
                        status: "in_progress",
                      });
                      yield* controller.emitSessionUpdate({
                        sessionUpdate: "tool_call_update",
                        toolCallId: "call_progress_1",
                        status: "completed",
                      });
                      pushStep(PLANNER_RESPONSE_STEP, "tool done");
                      pushStep(ERROR_MESSAGE_STEP, NETWORK_ISSUE_BANNER_TEXT);
                      return END_TURN;
                    }
                    pushStep(PLANNER_RESPONSE_STEP, "done");
                    yield* controller.emitSessionUpdate(AGY_USAGE);
                    yield* controller.emitSessionUpdate({
                      sessionUpdate: "agent_message_chunk",
                      content: { type: "text", text: "Completed after reset" },
                    });
                    return END_TURN;
                  }),
              });
              yield* Effect.addFinalizer(() => fake.controller.close());
              return fake.attach(runtimeInput);
            }),
        });
        const harnessA = yield* AdapterHarness.open(adapterA, {
          threadId: ThreadId.make("thread-agy-reset-progress"),
          providerSessionId: ProviderSessionId.make("provider-session-agy-reset-progress"),
          modelSelection: { instanceId: instanceA, model: "gemini-4-neon" },
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: dir,
        });
        const threadA = yield* harnessA.ensureThread();
        const turnA = yield* threadA.startTurn("Long task with intermittent blips");
        const terminalFiberA = yield* Effect.forkChild(turnA.awaitTerminal());

        // Attempt 1 fails -> schedules retry #1 (5s)
        yield* harnessA.awaitEventOf(
          "turn_item.updated",
          (e) =>
            e.turnItem.runId === turnA.runId &&
            e.turnItem.type === "error" &&
            e.turnItem.status === "running" &&
            e.turnItem.retry?.attempt === 1 &&
            e.turnItem.retry?.retryDelayMs === 5_000,
        );
        yield* TestClock.adjust("5 seconds");

        // Attempt 2 fails -> schedules retry #2 (15s)
        yield* harnessA.awaitEventOf(
          "turn_item.updated",
          (e) =>
            e.turnItem.runId === turnA.runId &&
            e.turnItem.type === "error" &&
            e.turnItem.status === "running" &&
            e.turnItem.retry?.attempt === 2 &&
            e.turnItem.retry?.retryDelayMs === 15_000,
        );
        yield* TestClock.adjust("15 seconds");

        // Attempt 3 makes tool_call progress, then fails -> backoff MUST reset to attempt #1 (5s)!
        yield* harnessA.awaitEventOf(
          "turn_item.updated",
          (e) =>
            e.turnItem.runId === turnA.runId &&
            e.turnItem.type === "error" &&
            e.turnItem.status === "running" &&
            e.turnItem.retry?.attempt === 1 &&
            e.turnItem.retry?.retryDelayMs === 5_000 &&
            partAAttempts === 3,
        );
        yield* TestClock.adjust("5 seconds");

        const terminalA = yield* Fiber.join(terminalFiberA);
        assert.equal(terminalA.status, "completed");
        assert.equal(partAAttempts, 4);

        // Part B: Default 12h network schedule MUST still cap blank-reply retries at ACP_EMPTY_RESPONSE_MAX_RETRIES (5).
        let blankAttempts = 0;
        const instanceB = ProviderInstanceId.make("antigravity-blank-cap");
        const adapterB = yield* makeAntigravityAdapter({
          instanceId: instanceB,
          selfInvocation,
          withProcess: (_stop, task) => task,
          defaultModel: Effect.succeed("gemini-4-neon"),
          makeRuntime: (runtimeInput) =>
            Effect.gen(function* () {
              const fake = yield* makeFakeAcpRuntime({
                initializeResult: agyInit(),
                sessionId: SESSION_ID,
                configOptions: agyConfigOptions(),
                modes: agyModes(),
                models: agyModels(),
                onPrompt: (_request, _opts, controller) =>
                  Effect.gen(function* () {
                    blankAttempts += 1;
                    yield* controller.emitSessionUpdate({
                      sessionUpdate: "agent_thought_chunk",
                      content: { type: "text", text: `Thinking ${blankAttempts}` },
                    });
                    yield* controller.emitSessionUpdate({
                      sessionUpdate: "agent_message_chunk",
                      content: { type: "text", text: "  \n" },
                    });
                    yield* controller.emitSessionUpdate(AGY_USAGE);
                    return END_TURN;
                  }),
              });
              yield* Effect.addFinalizer(() => fake.controller.close());
              return fake.attach(runtimeInput);
            }),
        });
        const harnessB = yield* AdapterHarness.open(adapterB, {
          threadId: ThreadId.make("thread-agy-blank-cap"),
          providerSessionId: ProviderSessionId.make("provider-session-agy-blank-cap"),
          modelSelection: { instanceId: instanceB, model: "gemini-4-neon" },
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: dir,
        });
        const threadB = yield* harnessB.ensureThread();
        const turnB = yield* threadB.startTurn("Empty reply cap test");
        const terminalFiberB = yield* Effect.forkChild(turnB.awaitTerminal());
        for (let i = 1; i <= ACP_EMPTY_RESPONSE_MAX_RETRIES; i += 1) {
          yield* harnessB.awaitEventOf(
            "turn_item.updated",
            (e) =>
              e.turnItem.runId === turnB.runId &&
              e.turnItem.type === "error" &&
              e.turnItem.status === "running" &&
              e.turnItem.retry?.attempt === i &&
              e.turnItem.retry?.maxAttempts === ACP_EMPTY_RESPONSE_MAX_RETRIES,
          );
          yield* TestClock.adjust("5 seconds");
        }
        const terminalB = yield* Fiber.join(terminalFiberB);
        assert.equal(terminalB.status, "completed");
        assert.equal(blankAttempts, ACP_EMPTY_RESPONSE_MAX_RETRIES + 1);
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "fails fast on retryable:false errors, cancels backoff on manual steer or session close, and supports delegated child threads",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const selfInvocation = yield* resolveSelfInvocation();
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-cancel-child-" });
        const profile = path.join(dir, "profile");
        const dbPath = path.join(profile, "antigravity-acp", "conversations", `${SESSION_ID}.db`);
        yield* fs.makeDirectory(path.dirname(dbPath), { recursive: true });
        let nextStepIdx = 0;
        const pushStep = (stepType: number, payload?: string) => {
          appendNativeSteps(dbPath, [[nextStepIdx++, stepType, STATUS_DONE, payload]]);
        };

        // Case 1: retryable: false (Google account VALIDATION_REQUIRED) fails fast with zero retries.
        let failFastAttempts = 0;
        const instance1 = ProviderInstanceId.make("antigravity-fail-fast");
        const adapter1 = yield* makeAntigravityAdapter({
          instanceId: instance1,
          selfInvocation,
          profileDirectory: profile,
          withProcess: (_stop, task) => task,
          defaultModel: Effect.succeed("gemini-4-neon"),
          makeRuntime: (runtimeInput) =>
            Effect.gen(function* () {
              const fake = yield* makeFakeAcpRuntime({
                initializeResult: agyInit(),
                sessionId: SESSION_ID,
                configOptions: agyConfigOptions(),
                modes: agyModes(),
                models: agyModels(),
                onPrompt: () =>
                  Effect.sync(() => {
                    failFastAttempts += 1;
                    pushStep(USER_INPUT_STEP, "prompt");
                    pushStep(
                      ERROR_MESSAGE_STEP,
                      JSON.stringify({
                        error: {
                          code: 403,
                          status: "PERMISSION_DENIED",
                          details: [
                            {
                              "@type": "type.googleapis.com/google.rpc.ErrorInfo",
                              domain: "cloudcode-pa.googleapis.com",
                              reason: "VALIDATION_REQUIRED",
                            },
                          ],
                        },
                      }),
                    );
                    return END_TURN;
                  }),
              });
              yield* Effect.addFinalizer(() => fake.controller.close());
              return fake.attach(runtimeInput);
            }),
        });
        const harness1 = yield* AdapterHarness.open(adapter1, {
          threadId: ThreadId.make("thread-agy-fail-fast"),
          providerSessionId: ProviderSessionId.make("provider-session-agy-fail-fast"),
          modelSelection: { instanceId: instance1, model: "gemini-4-neon" },
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: dir,
        });
        const thread1 = yield* harness1.ensureThread();
        const turn1 = yield* thread1.turn("Must fail fast");
        assert.equal(turn1.terminal.status, "failed");
        assert.equal(turn1.terminal.failure?.code, "VALIDATION_REQUIRED");
        assert.equal(turn1.terminal.failure?.retryable, false);
        assert.equal(failFastAttempts, 1);

        // Case 2: Manual steer during backoff cancels retry timer and completes with the new message.
        let steerAttempts = 0;
        const steerReceived: Array<string> = [];
        const instance2 = ProviderInstanceId.make("antigravity-steer-cancel");
        const adapter2 = yield* makeAntigravityAdapter({
          instanceId: instance2,
          selfInvocation,
          profileDirectory: profile,
          withProcess: (_stop, task) => task,
          defaultModel: Effect.succeed("gemini-4-neon"),
          makeRuntime: (runtimeInput) =>
            Effect.gen(function* () {
              const fake = yield* makeFakeAcpRuntime({
                initializeResult: agyInit(),
                sessionId: SESSION_ID,
                configOptions: agyConfigOptions(),
                modes: agyModes(),
                models: agyModels(),
                onPrompt: (request, _opts, controller) =>
                  Effect.gen(function* () {
                    steerAttempts += 1;
                    const text = request.prompt
                      .map((part) => (part.type === "text" ? part.text : ""))
                      .join("\n");
                    steerReceived.push(text);
                    pushStep(USER_INPUT_STEP, text);
                    if (steerAttempts === 1) {
                      pushStep(ERROR_MESSAGE_STEP, NETWORK_ISSUE_BANNER_TEXT);
                      return END_TURN;
                    }
                    pushStep(PLANNER_RESPONSE_STEP, "Handled steer");
                    yield* controller.emitSessionUpdate(AGY_USAGE);
                    yield* controller.emitSessionUpdate({
                      sessionUpdate: "agent_message_chunk",
                      content: { type: "text", text: "Handled user steer" },
                    });
                    return END_TURN;
                  }),
              });
              yield* Effect.addFinalizer(() => fake.controller.close());
              return fake.attach(runtimeInput);
            }),
        });
        const harness2 = yield* AdapterHarness.open(adapter2, {
          threadId: ThreadId.make("thread-agy-steer-cancel"),
          providerSessionId: ProviderSessionId.make("provider-session-agy-steer-cancel"),
          modelSelection: { instanceId: instance2, model: "gemini-4-neon" },
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: dir,
        });
        const thread2 = yield* harness2.ensureThread();
        const turn2 = yield* thread2.startTurn("Initial message before steer");
        yield* harness2.awaitEventOf(
          "turn_item.updated",
          (e) =>
            e.turnItem.runId === turn2.runId &&
            e.turnItem.type === "error" &&
            e.turnItem.status === "running",
        );
        yield* turn2.steer("Switch to a new instruction");
        const turn2Terminal = yield* turn2.awaitTerminal();
        assert.equal(turn2Terminal.status, "completed");
        assert.equal(steerAttempts, 2);
        assert.include(steerReceived[1] ?? "", "Switch to a new instruction");
        // Advancing clock past the cancelled 5s backoff must NOT fire any zombie retry.
        yield* TestClock.adjust("1 hour");
        assert.equal(steerAttempts, 2);

        // Case 3: Closing the session scope (thread archive/delete) during backoff cancels retry permanently.
        let archivedAttempts = 0;
        const instance3 = ProviderInstanceId.make("antigravity-archive-cancel");
        const adapter3 = yield* makeAntigravityAdapter({
          instanceId: instance3,
          selfInvocation,
          profileDirectory: profile,
          withProcess: (_stop, task) => task,
          defaultModel: Effect.succeed("gemini-4-neon"),
          makeRuntime: (runtimeInput) =>
            Effect.gen(function* () {
              const fake = yield* makeFakeAcpRuntime({
                initializeResult: agyInit(),
                sessionId: SESSION_ID,
                configOptions: agyConfigOptions(),
                modes: agyModes(),
                models: agyModels(),
                onPrompt: () =>
                  Effect.sync(() => {
                    archivedAttempts += 1;
                    pushStep(USER_INPUT_STEP, "prompt");
                    pushStep(ERROR_MESSAGE_STEP, NETWORK_ISSUE_BANNER_TEXT);
                    return END_TURN;
                  }),
              });
              yield* Effect.addFinalizer(() => fake.controller.close());
              return fake.attach(runtimeInput);
            }),
        });
        const archiveScope = yield* Scope.make();
        const harness3 = yield* AdapterHarness.open(adapter3, {
          threadId: ThreadId.make("thread-agy-archive-cancel"),
          providerSessionId: ProviderSessionId.make("provider-session-agy-archive-cancel"),
          modelSelection: { instanceId: instance3, model: "gemini-4-neon" },
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: dir,
        }).pipe(Effect.provideService(Scope.Scope, archiveScope));
        const thread3 = yield* harness3.ensureThread();
        const turn3 = yield* thread3.startTurn("Will be archived mid-backoff");
        yield* harness3.awaitEventOf(
          "turn_item.updated",
          (e) =>
            e.turnItem.runId === turn3.runId &&
            e.turnItem.type === "error" &&
            e.turnItem.status === "running",
        );
        yield* Scope.close(archiveScope, Exit.void);
        yield* TestClock.adjust("2 hours");
        assert.equal(archivedAttempts, 1);

        // Case 4: Delegated child thread stays alive across transient outage without prematurely failing to parent.
        let childAttempts = 0;
        const childOutageFailures = 5;
        const instance4 = ProviderInstanceId.make("antigravity-delegated-child");
        const adapter4 = yield* makeAntigravityAdapter({
          instanceId: instance4,
          selfInvocation,
          profileDirectory: profile,
          withProcess: (_stop, task) => task,
          defaultModel: Effect.succeed("gemini-4-neon"),
          makeRuntime: (runtimeInput) =>
            Effect.gen(function* () {
              const fake = yield* makeFakeAcpRuntime({
                initializeResult: agyInit(),
                sessionId: SESSION_ID,
                configOptions: agyConfigOptions(),
                modes: agyModes(),
                models: agyModels(),
                onPrompt: (_request, _opts, controller) =>
                  Effect.gen(function* () {
                    childAttempts += 1;
                    pushStep(USER_INPUT_STEP, "delegated prompt");
                    if (childAttempts <= childOutageFailures) {
                      pushStep(ERROR_MESSAGE_STEP, NETWORK_ISSUE_BANNER_TEXT);
                      return END_TURN;
                    }
                    pushStep(PLANNER_RESPONSE_STEP, "Child finished");
                    yield* controller.emitSessionUpdate(AGY_USAGE);
                    yield* controller.emitSessionUpdate({
                      sessionUpdate: "agent_message_chunk",
                      content: { type: "text", text: "Delegated child result" },
                    });
                    return END_TURN;
                  }),
              });
              yield* Effect.addFinalizer(() => fake.controller.close());
              return fake.attach(runtimeInput);
            }),
        });
        const harness4 = yield* AdapterHarness.open(adapter4, {
          threadId: ThreadId.make("thread-agy-delegated-child"),
          providerSessionId: ProviderSessionId.make("provider-session-agy-delegated-child"),
          modelSelection: { instanceId: instance4, model: "gemini-4-neon" },
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: dir,
        });
        const childThread = yield* harness4.ensureThread();
        const childTurn = yield* childThread.startTurn("Delegated child task", {
          createdBy: "agent",
          creationSource: "server",
          senderThreadId: ThreadId.make("thread-parent-coordinator"),
        });
        const childTerminalFiber = yield* Effect.forkChild(childTurn.awaitTerminal());
        for (let i = 0; i < childOutageFailures; i += 1) {
          yield* harness4.awaitEventOf(
            "turn_item.updated",
            (e) =>
              e.turnItem.runId === childTurn.runId &&
              e.turnItem.type === "error" &&
              e.turnItem.status === "running" &&
              e.turnItem.retry?.attempt === i + 1,
          );
          // Parent must NOT receive any premature turn.terminal while child is retrying.
          assert.isFalse(harness4.events().some((e) => e.type === "turn.terminal"));
          yield* TestClock.adjust(ACP_AUTO_RETRY_DELAYS_MS[i]!);
        }
        const childTerminal = yield* Fiber.join(childTerminalFiber);
        assert.equal(childTerminal.status, "completed");
        assert.equal(childAttempts, childOutageFailures + 1);
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "does not kill a running hold-expired detached background command or unawaited current-turn command on ifIdle reconnect",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const selfInvocation = yield* resolveSelfInvocation();
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-ifidle-bg-" });
        const profile = path.join(dir, "profile");
        const instanceId = ProviderInstanceId.make("antigravity-ifidle-bg");
        const dbPath = path.join(profile, "antigravity-acp", "conversations", `${SESSION_ID}.db`);
        yield* fs.makeDirectory(path.dirname(dbPath), { recursive: true });

        let stepIdx = 0;
        const pushStep = (stepType: number, text: string) => {
          stepIdx += 1;
          appendNativeSteps(dbPath, [[stepIdx, stepType, STATUS_DONE, text]]);
        };

        let runtimeCount = 0;
        let promptCalls = 0;
        const releasePrompt6 = yield* Deferred.make<void>();
        let activeController:
          | Parameters<
              NonNullable<NonNullable<Parameters<typeof makeFakeAcpRuntime>[0]>["onPrompt"]>
            >[2]
          | undefined;
        const longCmd = {
          toolCallId: "call_long_bg",
          kind: "execute",
          title: "long build",
          rawInput: { CommandLine: "long build", WaitMsBeforeAsync: 10000 },
        } as const;
        const currentTurnCmd = {
          toolCallId: "call_unawaited_curr",
          kind: "execute",
          title: "second bg task",
          rawInput: { CommandLine: "second bg task", WaitMsBeforeAsync: 10000 },
        } as const;

        const adapter = yield* makeAntigravityAdapter({
          instanceId,
          selfInvocation,
          profileDirectory: profile,
          withProcess: (_stop, task) => task,
          defaultModel: Effect.succeed("gemini-4-neon"),
          continuationRequests: { offer: () => Effect.void },
          makeRuntime: (runtimeInput) =>
            Effect.gen(function* () {
              runtimeCount += 1;
              const fake = yield* makeFakeAcpRuntime({
                initializeResult: agyInit(),
                sessionId: SESSION_ID,
                configOptions: agyConfigOptions(),
                modes: agyModes(),
                models: agyModels(),
                onPrompt: (_request, _opts, controller) =>
                  Effect.gen(function* () {
                    activeController = controller;
                    promptCalls += 1;
                    pushStep(USER_INPUT_STEP, `prompt-${promptCalls}`);
                    if (promptCalls === 1) {
                      // Turn 1 starts a long background command and settles its prompt while it keeps running.
                      yield* controller.emitSessionUpdate({
                        sessionUpdate: "tool_call",
                        ...longCmd,
                        status: "in_progress",
                      });
                      yield* controller.emitSessionUpdate({
                        sessionUpdate: "agent_message_chunk",
                        content: { type: "text", text: "Started long build." },
                      });
                      yield* controller.emitSessionUpdate(AGY_USAGE);
                      pushStep(PLANNER_RESPONSE_STEP, "Started long build.");
                      return END_TURN;
                    }
                    if (promptCalls >= 2 && promptCalls <= 4) {
                      // Turn 2 hits 3 consecutive transient network errors (triggers needsReconnect="ifIdle" on 3rd attempt).
                      pushStep(ERROR_MESSAGE_STEP, NETWORK_ISSUE_BANNER_TEXT);
                      return END_TURN;
                    }
                    if (promptCalls === 5) {
                      pushStep(PLANNER_RESPONSE_STEP, "Turn 2 recovered.");
                      yield* controller.emitSessionUpdate(AGY_USAGE);
                      yield* controller.emitSessionUpdate({
                        sessionUpdate: "agent_message_chunk",
                        content: { type: "text", text: "Turn 2 recovered." },
                      });
                      return END_TURN;
                    }
                    if (promptCalls === 6) {
                      // Turn 3 starts a running command; wait until the caller marks it unawaited, then hit 3 network errors.
                      yield* controller.emitSessionUpdate({
                        sessionUpdate: "tool_call",
                        ...currentTurnCmd,
                        status: "in_progress",
                      });
                      yield* Deferred.await(releasePrompt6);
                      pushStep(ERROR_MESSAGE_STEP, NETWORK_ISSUE_BANNER_TEXT);
                      return END_TURN;
                    }
                    if (promptCalls === 7 || promptCalls === 8) {
                      pushStep(ERROR_MESSAGE_STEP, NETWORK_ISSUE_BANNER_TEXT);
                      return END_TURN;
                    }
                    pushStep(PLANNER_RESPONSE_STEP, "Turn 3 recovered.");
                    yield* controller.emitSessionUpdate(AGY_USAGE);
                    yield* controller.emitSessionUpdate({
                      sessionUpdate: "agent_message_chunk",
                      content: { type: "text", text: "Turn 3 recovered." },
                    });
                    return END_TURN;
                  }),
              });
              yield* Effect.addFinalizer(() => fake.controller.close());
              return fake.attach(runtimeInput);
            }),
        });

        const harness = yield* AdapterHarness.open(adapter, {
          threadId: ThreadId.make("thread-agy-ifidle-bg"),
          providerSessionId: ProviderSessionId.make("provider-session-agy-ifidle-bg"),
          modelSelection: { instanceId, model: "gemini-4-neon" },
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: dir,
        });
        const thread = yield* harness.ensureThread();

        // Turn 1: let the 30-minute post-settle hold expire so the command is hold-expired yet still running.
        const turn1 = yield* thread.startTurn("start long build");
        yield* harness.awaitEventOf(
          "turn_item.updated",
          (e) =>
            e.turnItem.runId === turn1.runId &&
            e.turnItem.type === "assistant_message" &&
            e.turnItem.status === "completed",
          "turn1 assistant completed",
        );
        yield* TestClock.adjust("20 minutes");
        yield* TestClock.adjust("11 minutes");
        assert.equal((yield* turn1.awaitTerminal()).status, "completed");
        assert.isFalse(yield* harness.session.hasPendingBackgroundWork!);
        assert.isTrue(yield* harness.session.hasRunningDetachedCommand!);

        // Turn 2: 3 consecutive network errors hit needsReconnect="ifIdle"; must reuse live runtime!
        const turn2 = yield* thread.startTurn("check status while build runs");
        const turn2Fiber = yield* Effect.forkChild(turn2.awaitTerminal());
        for (let i = 0; i < 3; i += 1) {
          yield* harness.awaitEventOf(
            "turn_item.updated",
            (e) =>
              e.turnItem.runId === turn2.runId &&
              e.turnItem.type === "error" &&
              e.turnItem.status === "running" &&
              e.turnItem.retry?.attempt === i + 1,
            `turn2 retry attempt ${i + 1}`,
          );
          yield* TestClock.adjust(ACP_AUTO_RETRY_DELAYS_MS[i]!);
        }
        assert.equal((yield* Fiber.join(turn2Fiber)).status, "completed");
        assert.equal(runtimeCount, 1);

        // Complete the detached hold-expired command so Turn 3 tests an unawaited current-turn command in isolation.
        yield* activeController!.emitSessionUpdate({
          sessionUpdate: "tool_call_update",
          ...longCmd,
          status: "completed",
          rawOutput: { output: "Command exited with code 0.", exit_code: 0 },
        });
        yield* harness.awaitEventOf(
          "turn_item.updated",
          (e) =>
            e.turnItem.nativeItemRef?.nativeId === longCmd.toolCallId &&
            e.turnItem.status === "completed",
          "longCmd completed",
        );
        assert.isFalse(yield* harness.session.hasRunningDetachedCommand!);

        // Turn 3: start a command in the current turn, mark it unawaited, then hit 3 network errors.
        const turn3 = yield* thread.startTurn("start second bg task");
        const turn3Fiber = yield* Effect.forkChild(turn3.awaitTerminal());
        yield* harness.awaitEventOf(
          "turn_item.updated",
          (e) =>
            e.turnItem.runId === turn3.runId &&
            e.turnItem.nativeItemRef?.nativeId === currentTurnCmd.toolCallId &&
            e.turnItem.status === "running",
          "currentTurnCmd running",
        );
        yield* harness.session.awaitBackgroundTasks!({
          providerThread: thread.currentProviderThread(),
          taskIds: [currentTurnCmd.toolCallId],
          awaited: false,
        });
        yield* Deferred.succeed(releasePrompt6, undefined);
        for (let i = 0; i < 3; i += 1) {
          yield* harness.awaitEventOf(
            "turn_item.updated",
            (e) =>
              e.turnItem.runId === turn3.runId &&
              e.turnItem.type === "error" &&
              e.turnItem.status === "running" &&
              e.turnItem.retry?.attempt === i + 1,
            `turn3 retry attempt ${i + 1}`,
          );
          yield* TestClock.adjust(ACP_AUTO_RETRY_DELAYS_MS[i]!);
        }
        assert.equal((yield* Fiber.join(turn3Fiber)).status, "completed");
        assert.equal(runtimeCount, 1);
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "fails fast on permanent AcpTransportError (auth/setup/disk-full) during reconnect instead of retrying for 12 hours",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const selfInvocation = yield* resolveSelfInvocation();
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-reconnect-perm-" });

        const cases: ReadonlyArray<{
          readonly name: string;
          readonly makeReconnectError: (
            instanceId: ProviderInstanceId,
          ) => EffectAcpErrors.AcpError | ProviderSetupError;
        }> = [
          {
            name: "auth-sign-in",
            makeReconnectError: () =>
              new EffectAcpErrors.AcpTransportError({
                detail: "Sign in to Antigravity in Settings before you continue.",
                cause: "sign_in_required",
              }),
          },
          {
            name: "provider-setup",
            makeReconnectError: (instanceId) =>
              new ProviderSetupError({
                instanceId,
                operation: "start",
                detail: "Antigravity binary is missing",
              }),
          },
          {
            name: "disk-full",
            makeReconnectError: () =>
              new EffectAcpErrors.AcpTransportError({
                detail: "SQLite error: database or disk is full",
                cause: "disk_full",
              }),
          },
        ];

        for (const testCase of cases) {
          let runtimeAttempts = 0;
          const instanceId = ProviderInstanceId.make(`antigravity-perm-${testCase.name}`);
          const adapter = yield* makeAntigravityAdapter({
            instanceId,
            selfInvocation,
            withProcess: (_stop, task) => task,
            defaultModel: Effect.succeed("gemini-4-neon"),
            makeRuntime: (runtimeInput) =>
              Effect.gen(function* () {
                runtimeAttempts += 1;
                if (runtimeAttempts >= 2) {
                  return yield* Effect.fail(testCase.makeReconnectError(instanceId));
                }
                const fake = yield* makeFakeAcpRuntime({
                  initializeResult: agyInit(),
                  sessionId: `${SESSION_ID}-${testCase.name}`,
                  configOptions: agyConfigOptions(),
                  modes: agyModes(),
                  models: agyModels(),
                  onPrompt: (_request, _opts, controller) =>
                    Effect.gen(function* () {
                      // First attempt dies with transient transport crash -> triggers reconnect.
                      yield* controller.terminate(acpTransportError("process exited"));
                      return yield* Effect.fail(acpTransportError("process exited"));
                    }),
                });
                yield* Effect.addFinalizer(() => fake.controller.close());
                return fake.attach(runtimeInput);
              }),
          });

          const harness = yield* AdapterHarness.open(adapter, {
            threadId: ThreadId.make(`thread-perm-${testCase.name}`),
            providerSessionId: ProviderSessionId.make(`ps-perm-${testCase.name}`),
            modelSelection: { instanceId, model: "gemini-4-neon" },
            runtimeMode: "full-access",
            interactionMode: "default",
            cwd: dir,
          });
          const thread = yield* harness.ensureThread();
          const turn = yield* thread.startTurn("Trigger crash then permanent reconnect failure");
          const terminalFiber = yield* Effect.forkChild(turn.awaitTerminal());
          yield* harness.awaitEventOf(
            "turn_item.updated",
            (e) =>
              e.turnItem.runId === turn.runId &&
              e.turnItem.type === "error" &&
              e.turnItem.status === "running" &&
              e.turnItem.retry?.attempt === 1,
          );
          yield* TestClock.adjust(ACP_AUTO_RETRY_DELAYS_MS[0]!);
          const terminal = yield* Fiber.join(terminalFiber);
          assert.equal(terminal.status, "failed", testCase.name);
          assert.equal(
            runtimeAttempts,
            2,
            `${testCase.name} must stop after the first permanent reconnect failure`,
          );
        }
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "does not reset auto-retry backoff on failed/cancelled/in_progress compaction_update and exhausts budget cleanly",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const selfInvocation = yield* resolveSelfInvocation();
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-compaction-retry-" });
        const instanceId = ProviderInstanceId.make("antigravity-compaction-retry");
        const budget = [1_000, 2_000, 3_000] as const;

        let attempts = 0;
        const adapter = yield* makeAcpAdapter({
          instanceId,
          selfInvocation,
          flavor: {
            ...makeAntigravityAcpAdapterFlavor({
              instanceId,
              selfInvocation,
              defaultModel: Effect.succeed("gemini-4-neon"),
              withProcess: (_close, effect) => effect,
              random: yield* SecureRandom.SecureRandom,
              fileSystem: fs,
              path,
              host: yield* ProviderHost.ProviderHost,
              makeRuntime: (runtimeInput) =>
                Effect.gen(function* () {
                  const fake = yield* makeFakeAcpRuntime({
                    initializeResult: agyInit(),
                    sessionId: SESSION_ID,
                    configOptions: agyConfigOptions(),
                    modes: agyModes(),
                    models: agyModels(),
                    onPrompt: (_request, _opts, controller) =>
                      Effect.gen(function* () {
                        attempts += 1;
                        // Emit non-completed compaction updates before crashing; none may reset retry budget.
                        const status =
                          attempts === 1
                            ? ("in_progress" as const)
                            : attempts === 2
                              ? ("failed" as const)
                              : ("cancelled" as const);
                        yield* controller.emitSessionUpdate({
                          sessionUpdate: "compaction_update",
                          compactionId: `cmp-${attempts}`,
                          status,
                        });
                        yield* controller.terminate(acpTransportError("connection reset"));
                        return yield* Effect.fail(acpTransportError("connection reset"));
                      }),
                  });
                  yield* Effect.addFinalizer(() => fake.controller.close());
                  return fake.attach(runtimeInput);
                }),
            }),
            autoRetryDelaysMs: budget,
          },
        });

        const harness = yield* AdapterHarness.open(adapter, {
          threadId: ThreadId.make("thread-compaction-retry"),
          providerSessionId: ProviderSessionId.make("ps-compaction-retry"),
          modelSelection: { instanceId, model: "gemini-4-neon" },
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: dir,
        });
        const thread = yield* harness.ensureThread();
        const turn = yield* thread.startTurn("Repeated failed compactions then disconnect");
        const terminalFiber = yield* Effect.forkChild(turn.awaitTerminal());
        for (let i = 0; i < budget.length; i += 1) {
          yield* harness.awaitEventOf(
            "turn_item.updated",
            (e) =>
              e.turnItem.runId === turn.runId &&
              e.turnItem.type === "error" &&
              e.turnItem.status === "running" &&
              e.turnItem.retry?.attempt === i + 1,
          );
          yield* TestClock.adjust(budget[i]!);
        }
        const terminal = yield* Fiber.join(terminalFiber);
        assert.equal(terminal.status, "failed");
        assert.equal(attempts, budget.length + 1);
      }).pipe(Effect.provide(layerSession)),
  );
});
