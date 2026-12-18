import * as NodeSqlite from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type * as EffectAcpSchema from "effect-acp/compat";
import type { OrchestrationV2ProviderFailure } from "@t3tools/contracts";

import {
  readAntigravityContextVersion,
  watchAntigravityPromptOutcome,
} from "./AntigravityTurnOutcome.ts";

const USER_INPUT = 14;
const PLANNER_RESPONSE = 15;
const TOOL = 8;
const ERROR_MESSAGE = 17;
const CHECKPOINT = 23;
const STATUS_RUNNING = 2;
const STATUS_DONE = 3;
const STATUS_ERROR = 4;

// Error-step payloads trimmed from Antigravity 1.4.5 against a local Gemini endpoint.
const errorPayload = (error: string) =>
  Buffer.concat([
    Buffer.from([0x0a, 0x24]),
    Buffer.from(
      `Agent execution terminated due to error.\u0012agent executor error: ${error}: ${error}\n(1) attached stack trace\n  -- stack trace:`,
    ),
  ]);
// An unparsable reset timestamp must not hide the reset delay, nor a retry delay outrank it.
const QUOTA_ERROR = errorPayload(
  "Error 429, Message: Quota exhausted for test model., Status: RESOURCE_EXHAUSTED, Details: [map[@type:type.googleapis.com/google.rpc.RetryInfo retryDelay:42s] map[@type:type.googleapis.com/google.rpc.ErrorInfo domain:googleapis.com metadata:map[quotaResetDelay:3600s quotaResetTimeStamp:soon] reason:QUOTA_EXHAUSTED]]",
);
const RATE_LIMIT_ERROR = errorPayload(
  "Error 429, Message: Resource has been exhausted (e.g. check quota)., Status: RESOURCE_EXHAUSTED, Details: [map[@type:type.googleapis.com/google.rpc.ErrorInfo domain:cloudcode-pa.googleapis.com reason:RATE_LIMIT_EXCEEDED] map[@type:type.googleapis.com/google.rpc.RetryInfo retryDelay:42s]]",
);
const RETIRED_QUOTA_ERROR = errorPayload(
  "Error 429, Message: Quota exhausted for test model., Status: RESOURCE_EXHAUSTED, Details: [map[@type:type.googleapis.com/google.rpc.ErrorInfo domain:googleapis.com metadata:map[quotaResetDelay:3600s quotaResetTimeStamp:2026-11-09T01:05:00Z] reason:QUOTA_EXHAUSTED]]",
);
const INVALID_ARGUMENT_ERROR = errorPayload(
  "Error 400, Message: Request contains an invalid argument., Status: INVALID_ARGUMENT, Details: []",
);
// The harness renders a gateway failure with its HTTP status line in place of a gRPC status.
const BAD_GATEWAY_ERROR = Buffer.concat([
  errorPayload(
    "Error 502, Message: Bad Gateway: Failed to connect to backend API, Status: 502 Bad Gateway, Details: []",
  ),
  Buffer.from("\nThe model is currently unreachable."),
]);
const VERIFICATION_URL =
  "https://accounts.google.com/v3/signin/continue?plt=fixture&flowName=GlifWebSignIn";
const CLASSIC_VERIFICATION_URL =
  "https://accounts.google.com/signin/continue?sarp=1&scc=1&plt=fixture&flowName=GlifWebSignIn";
const verificationError = (url: string | undefined, compact = false) => {
  const response = {
    error: {
      code: 403,
      details: [
        { "@type": "type.googleapis.com/google.rpc.Help", links: [] },
        {
          "@type": "type.googleapis.com/google.rpc.ErrorInfo",
          domain: "cloudcode-pa.googleapis.com",
          metadata: { validation_url: url },
          reason: "VALIDATION_REQUIRED",
        },
      ],
      message: "Verify your account to continue.",
      status: "PERMISSION_DENIED",
    },
  };
  const body = compact ? JSON.stringify(response) : JSON.stringify(response, null, 2);
  return errorPayload(
    `Verification Required\u0012PERMISSION_DENIED (code 403): Verify your account to continue.\u001aHTTP 403 Forbidden\n\n${body}\n`,
  );
};
// Vertex Claude rejects a resumed history whose saved thinking block lost its signature.
const MISSING_SIGNATURE_ERROR = errorPayload(
  'Error 400, Message: {"type":"error","error":{"type":"invalid_request_error","message":"messages.1.content.0.thinking.signature: Field required"},"request_id":"req_vrtx_test"}, Status: INVALID_ARGUMENT, Details: []',
);
const INVALID_SIGNATURE_ERROR = errorPayload(
  'Error 400, Message: {"type":"error","error":{"type":"invalid_request_error","message":"messages.3.content.0: Invalid `signature` in `thinking` block"}}, Status: INVALID_ARGUMENT, Details: []',
);
const NOT_FOUND_ERROR = errorPayload(
  "Error 404, Message: Requested entity was not found., Status: NOT_FOUND, Details: []",
);
// Antigravity 1.5 with a Google account writes "STATUS (code NNN): message", then the HTTP body.
const STATUS_NOT_FOUND_ERROR = Buffer.concat([
  Buffer.from([0x12, 0x37]),
  Buffer.from(
    'NOT_FOUND (code 404): Requested entity was not found.\u001a\u0080\u0001HTTP 404 Not Found\n\n{"error":{"code":404,"message":"Requested entity was not found.","status":"NOT_FOUND"}}',
  ),
]);
// Antigravity 1.5 states the quota reset only as a Go duration in its message.
const STATUS_QUOTA_ERROR = Buffer.concat([
  Buffer.from([0x12, 0x6e]),
  Buffer.from(
    "RESOURCE_EXHAUSTED (code 429): Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 4m42s.",
  ),
]);
// Antigravity 1.5 can attach the quota details only as the HTTP JSON body, pretty-printed or compact.
const jsonQuotaError = (metadata: Record<string, string>, compact = false) => {
  const response = {
    error: {
      code: 429,
      details: [
        {
          "@type": "type.googleapis.com/google.rpc.ErrorInfo",
          domain: "cloudcode-pa.googleapis.com",
          metadata,
          reason: "QUOTA_EXHAUSTED",
        },
        { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "42s" },
      ],
      message: "Quota exhausted for test model.",
      status: "RESOURCE_EXHAUSTED",
    },
  };
  const body = compact ? JSON.stringify(response) : JSON.stringify(response, null, 2);
  return errorPayload(
    `RESOURCE_EXHAUSTED (code 429): Quota exhausted for test model.\u001aHTTP 429 Too Many Requests\n\n${body}\n`,
  );
};
// Transport errors trimmed from Antigravity 1.5.27 when a network switch or drop breaks SSE.
// Protobuf field tag 0x32 ('2') follows the message string directly in the native step blob.
const NETWORK_BANNER_EOF_ERROR = Buffer.from(
  'There was a network issue connecting to the server, please try again.\u0012agent executor error: generating and executing: request failed: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse": EOF',
);
const REQUEST_EOF_ERROR = Buffer.from(
  'API error (attempt 1): request failed: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse": EOF2&419c72e6-5854-4d01-8691-a181bc37a8e0-1',
);
const STREAM_UNEXPECTED_EOF_ERROR = Buffer.from(
  "API error (attempt 1): stream reading error: unexpected EOF2'778b0295-6b4e-4b03-b65f-932f3d10dc43-72",
);
const STREAM_IDLE_TIMEOUT_ERROR = Buffer.from(
  "API error (attempt 1): request failed: stream idle timeout (5m0s): context deadline exceeded2(5a73b415-4a99-488e-8134-6f9bbc556d6f-213",
);
const UNKNOWN_INTERNAL_ERROR = errorPayload("unexpected planner state transition");
// The model's reply quoting the agent's quota notice is an ordinary planner response.
const QUOTED_NOTICE = Buffer.from(
  "Usage Limit Reached\n\nYou have reached your current quota for this period. Your limit will reset in 1 hour.",
);
const reusable = (failure: OrchestrationV2ProviderFailure) =>
  ({ failure, threadDisposition: "reusable" }) as const;
const failureOf = <A>(outcome: A | "completed" | "in_progress") =>
  outcome === "completed" || outcome === "in_progress"
    ? assert.fail(`expected no ${outcome} outcome`)
    : outcome;

describe("watchAntigravityPromptOutcome", () => {
  it.effect("fails only turns whose own steps end in an upstream error", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const profileDirectory = yield* fs.makeTempDirectoryScoped();
      const sessionId = "e6aba774-5472-4277-b6ee-27b2e05570a7";
      const conversations = path.join(profileDirectory, "antigravity-acp", "conversations");
      yield* fs.makeDirectory(conversations, { recursive: true });
      let nextIndex = 0;
      const appendSteps = (steps: ReadonlyArray<readonly [number, Uint8Array]>) => {
        const database = new NodeSqlite.DatabaseSync(path.join(conversations, `${sessionId}.db`));
        try {
          database.exec(
            "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB)",
          );
          const insert = database.prepare("INSERT INTO steps VALUES (?, ?, ?)");
          for (const [type, payload] of steps) insert.run(nextIndex++, type, payload);
        } finally {
          database.close();
        }
      };
      const turn = (
        steps: ReadonlyArray<readonly [number, Uint8Array]>,
        result: EffectAcpSchema.PromptResponse = { stopReason: "end_turn" },
        options?: { readonly retired?: boolean },
      ) =>
        Effect.gen(function* () {
          const check = yield* watchAntigravityPromptOutcome(profileDirectory, sessionId);
          appendSteps(steps);
          return failureOf(yield* check(result, options));
        });
      const input = Buffer.from("Run the fixture.");
      const reply = Buffer.from("FIXTURE_OK");

      // The first prompt creates the session log.
      assert.isUndefined(
        yield* turn([
          [USER_INPUT, input],
          [PLANNER_RESPONSE, reply],
        ]),
      );
      assert.deepEqual(
        yield* turn([
          [USER_INPUT, input],
          [ERROR_MESSAGE, QUOTA_ERROR],
        ]),
        reusable({
          class: "usage_limit",
          message: "You have reached your Antigravity quota for this period.",
          code: "RESOURCE_EXHAUSTED",
          retryable: true,
          resetAt: "1970-01-01T01:00:00.000Z",
        }),
      );
      assert.deepInclude(
        (yield* turn([
          [USER_INPUT, input],
          [ERROR_MESSAGE, STATUS_QUOTA_ERROR],
        ]))?.failure,
        { class: "usage_limit", resetAt: "1970-01-01T00:04:42.000Z" },
      );
      for (const compact of [false, true]) {
        assert.deepEqual(
          yield* turn([
            [USER_INPUT, input],
            [
              ERROR_MESSAGE,
              jsonQuotaError(
                { quotaResetDelay: "3600s", quotaResetTimeStamp: "2026-11-09T01:05:00Z" },
                compact,
              ),
            ],
          ]),
          reusable({
            class: "usage_limit",
            message: "You have reached your Antigravity quota for this period.",
            code: "RESOURCE_EXHAUSTED",
            retryable: true,
            resetAt: "2026-11-09T01:05:00.000Z",
          }),
        );
        // The quota reset delay outranks the retry delay here too.
        assert.equal(
          (yield* turn([
            [USER_INPUT, input],
            [ERROR_MESSAGE, jsonQuotaError({ quotaResetDelay: "3600s" }, compact)],
          ]))?.failure.resetAt,
          "1970-01-01T01:00:00.000Z",
        );
        assert.equal(
          (yield* turn([
            [USER_INPUT, input],
            [ERROR_MESSAGE, jsonQuotaError({}, compact)],
          ]))?.failure.resetAt,
          "1970-01-01T00:00:42.000Z",
        );
      }
      // The earlier error step is outside this turn.
      assert.isUndefined(
        yield* turn(
          [
            [USER_INPUT, input],
            [PLANNER_RESPONSE, QUOTED_NOTICE],
          ],
          {
            stopReason: "end_turn",
            usage: { inputTokens: 42, outputTokens: 3, totalTokens: 54 },
          },
        ),
      );
      assert.deepEqual(
        yield* turn([
          [USER_INPUT, input],
          [ERROR_MESSAGE, RATE_LIMIT_ERROR],
        ]),
        reusable({
          class: "usage_limit",
          message: "Resource has been exhausted (e.g. check quota).",
          code: "RESOURCE_EXHAUSTED",
          retryable: true,
          resetAt: "1970-01-01T00:00:42.000Z",
        }),
      );
      assert.deepEqual(
        yield* turn([
          [USER_INPUT, input],
          [ERROR_MESSAGE, INVALID_ARGUMENT_ERROR],
        ]),
        reusable({
          class: "provider_error",
          message: "Request contains an invalid argument.",
          code: "INVALID_ARGUMENT",
          retryable: false,
        }),
      );
      assert.deepInclude(
        (yield* turn([
          [USER_INPUT, input],
          [ERROR_MESSAGE, BAD_GATEWAY_ERROR],
        ]))?.failure,
        {
          class: "provider_error",
          message: "Bad Gateway: Failed to connect to backend API",
          retryable: true,
        },
      );
      // A prompt the watchdog retired keeps an absolute reset time but drops a relative one.
      assert.deepEqual(
        (yield* turn(
          [
            [USER_INPUT, input],
            [ERROR_MESSAGE, RATE_LIMIT_ERROR],
          ],
          undefined,
          { retired: true },
        ))?.failure.resetAt,
        undefined,
      );
      assert.equal(
        (yield* turn(
          [
            [USER_INPUT, input],
            [ERROR_MESSAGE, RETIRED_QUOTA_ERROR],
          ],
          undefined,
          { retired: true },
        ))?.failure.resetAt,
        "2026-11-09T01:05:00.000Z",
      );
      // A 404 after the turn already reached the model is a transient edge error, not a bad model.
      for (const error of [NOT_FOUND_ERROR, STATUS_NOT_FOUND_ERROR]) {
        assert.deepEqual(
          yield* turn([
            [USER_INPUT, input],
            [PLANNER_RESPONSE, reply],
            [TOOL, reply],
            [ERROR_MESSAGE, error],
          ]),
          {
            ...reusable({
              class: "provider_error",
              message: "Requested entity was not found.",
              code: "NOT_FOUND",
              retryable: true,
            }),
            resumeWith: "continue",
          },
        );
      }
      // A 404 before the model answered is an unknown or unentitled model.
      assert.equal(
        (yield* turn([
          [USER_INPUT, input],
          [ERROR_MESSAGE, STATUS_NOT_FOUND_ERROR],
        ]))?.failure.retryable,
        false,
      );
      // Mid-turn Go transport drops (EOF, network switches, stream idle timeouts) are retryable
      // transport errors and auto-resume once the turn has already reached the model.
      for (const error of [
        NETWORK_BANNER_EOF_ERROR,
        REQUEST_EOF_ERROR,
        STREAM_UNEXPECTED_EOF_ERROR,
      ]) {
        assert.deepEqual(
          yield* turn([
            [USER_INPUT, input],
            [PLANNER_RESPONSE, reply],
            [TOOL, reply],
            [ERROR_MESSAGE, error],
          ]),
          {
            ...reusable({
              class: "transport_error",
              message: "There was a network issue connecting to Antigravity. Retry this turn.",
              code: "NETWORK_ERROR",
              retryable: true,
            }),
            resumeWith: "continue",
          },
        );
      }
      // Before the model answered, the turn is not auto-resumed.
      assert.deepEqual(
        yield* turn([
          [USER_INPUT, input],
          [ERROR_MESSAGE, REQUEST_EOF_ERROR],
        ]),
        reusable({
          class: "transport_error",
          message: "There was a network issue connecting to Antigravity. Retry this turn.",
          code: "NETWORK_ERROR",
          retryable: true,
        }),
      );
      assert.deepEqual(
        yield* turn([
          [USER_INPUT, input],
          [PLANNER_RESPONSE, reply],
          [ERROR_MESSAGE, STREAM_IDLE_TIMEOUT_ERROR],
        ]),
        {
          ...reusable({
            class: "transport_error",
            message:
              "Antigravity timed out waiting for a response from the server. Retry this turn.",
            code: "STREAM_IDLE_TIMEOUT",
            retryable: true,
          }),
          resumeWith: "continue",
        },
      );
      // Unrecognized non-HTTP errors still fall back to a generic non-auto-resuming provider error.
      assert.deepEqual(
        yield* turn([
          [USER_INPUT, input],
          [PLANNER_RESPONSE, reply],
          [ERROR_MESSAGE, UNKNOWN_INTERNAL_ERROR],
        ]),
        reusable({
          class: "provider_error",
          message: "Antigravity stopped this turn because of an error.",
          code: null,
          retryable: null,
        }),
      );
      // A prompt-steer reads its own final step, but the model answering earlier in the turn counts.
      const steered = (
        beforeSteer: ReadonlyArray<readonly [number, Uint8Array]>,
        afterSteer: ReadonlyArray<readonly [number, Uint8Array]>,
      ) =>
        Effect.gen(function* () {
          const turnStart = yield* watchAntigravityPromptOutcome(profileDirectory, sessionId);
          appendSteps(beforeSteer);
          const check = yield* watchAntigravityPromptOutcome(
            profileDirectory,
            sessionId,
            turnStart,
          );
          appendSteps(afterSteer);
          return failureOf(yield* check({ stopReason: "end_turn" }));
        });
      assert.deepEqual(
        yield* steered(
          [
            [USER_INPUT, input],
            [PLANNER_RESPONSE, reply],
          ],
          [
            [USER_INPUT, input],
            [ERROR_MESSAGE, NOT_FOUND_ERROR],
          ],
        ),
        {
          ...reusable({
            class: "provider_error",
            message: "Requested entity was not found.",
            code: "NOT_FOUND",
            retryable: true,
          }),
          resumeWith: "continue",
        },
      );
      assert.equal(
        (yield* steered(
          [[USER_INPUT, input]],
          [
            [USER_INPUT, input],
            [ERROR_MESSAGE, NOT_FOUND_ERROR],
          ],
        ))?.failure.retryable,
        false,
      );
      const errorBeforeSteer = [
        [USER_INPUT, input],
        [PLANNER_RESPONSE, reply],
        [ERROR_MESSAGE, NOT_FOUND_ERROR],
      ] as const;
      assert.isUndefined(
        yield* steered(errorBeforeSteer, [
          [USER_INPUT, input],
          [PLANNER_RESPONSE, reply],
        ]),
      );
      assert.isUndefined(yield* steered(errorBeforeSteer, []));
      // Google account verification errors surface the verified continuation link on both
      // pretty-printed and compact HTTP bodies, while rejecting untrusted or malformed URLs.
      for (const [url, compact, accepted] of [
        [VERIFICATION_URL, false, true],
        [CLASSIC_VERIFICATION_URL, true, true],
        [undefined, false, false],
        [
          "https://accounts.google.com.example.invalid/v3/signin/continue?plt=fixture",
          false,
          false,
        ],
        ["https://accounts.google.com/v3/signin/continue?plt=fixture\u0007", false, false],
      ] as const) {
        assert.deepEqual(
          yield* turn([
            [USER_INPUT, input],
            [ERROR_MESSAGE, verificationError(url, compact)],
          ]),
          reusable({
            class: "permission_error",
            message: "Verify your Google account, then retry this turn.",
            code: "VALIDATION_REQUIRED",
            retryable: false,
            ...(accepted && url !== undefined ? { verificationUrl: url } : {}),
          }),
        );
      }
      assert.isUndefined(yield* turn([[PLANNER_RESPONSE, verificationError(VERIFICATION_URL)]]));
      // A saved thinking block without a valid signature fails every later prompt.
      for (const error of [MISSING_SIGNATURE_ERROR, INVALID_SIGNATURE_ERROR]) {
        const outcome = yield* turn([
          [USER_INPUT, input],
          [ERROR_MESSAGE, error],
        ]);
        assert.equal(outcome?.failure.code, "INVALID_THINKING_SIGNATURE");
        assert.equal(outcome?.threadDisposition, "broken");
      }
      // A completed tool keeps its usage, and the turn still fails.
      assert.equal(
        (yield* turn(
          [
            [USER_INPUT, input],
            [PLANNER_RESPONSE, reply],
            [TOOL, reply],
            [ERROR_MESSAGE, QUOTA_ERROR],
          ],
          {
            stopReason: "end_turn",
            usage: { inputTokens: 40, outputTokens: 5, totalTokens: 45 },
          },
        ))?.failure.class,
        "usage_limit",
      );
      assert.isUndefined(
        yield* turn([
          [USER_INPUT, input],
          [PLANNER_RESPONSE, reply],
        ]),
      );
      // The agent maps the SDK's QUOTA_EXHAUSTED stop reason to `refusal`.
      assert.deepEqual(
        yield* turn([], { stopReason: "refusal" }),
        reusable({
          class: "usage_limit",
          message: "You have reached your Antigravity quota for this period.",
          code: "QUOTA_EXHAUSTED",
          retryable: true,
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "marks a retired prompt completed only for a final DONE planner response without tool calls",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profileDirectory = yield* fs.makeTempDirectoryScoped();
        const sessionId = "b8c4a0d2-3d17-42b0-9a14-0e7d6c5b4a32";
        const conversations = path.join(profileDirectory, "antigravity-acp", "conversations");
        yield* fs.makeDirectory(conversations, { recursive: true });
        const varint = (value: number) => {
          const bytes: number[] = [];
          let remaining = value;
          do {
            let byte = remaining & 0x7f;
            remaining >>>= 7;
            if (remaining > 0) byte |= 0x80;
            bytes.push(byte);
          } while (remaining > 0);
          return Buffer.from(bytes);
        };
        const protoField = (field: number, body: Uint8Array) =>
          Buffer.concat([varint((field << 3) | 2), varint(body.length), body]);
        const finalPlannerPayload = protoField(20, protoField(1, Buffer.from("All done.")));
        const toolCallPlannerPayload = protoField(
          20,
          Buffer.concat([
            protoField(1, Buffer.from("Running command.")),
            protoField(7, protoField(1, Buffer.from("call_1"))),
          ]),
        );
        let nextIndex = 0;
        const runRetired = (steps: ReadonlyArray<readonly [number, number, number, Uint8Array]>) =>
          Effect.gen(function* () {
            const check = yield* watchAntigravityPromptOutcome(profileDirectory, sessionId);
            const database = new NodeSqlite.DatabaseSync(
              path.join(conversations, `${sessionId}.db`),
            );
            try {
              database.exec(
                "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_format INTEGER, step_payload BLOB)",
              );
              const insert = database.prepare("INSERT INTO steps VALUES (?, ?, ?, ?, ?)");
              for (const [type, status, format, payload] of steps) {
                insert.run(nextIndex++, type, status, format, payload);
              }
            } finally {
              database.close();
            }
            return yield* check({ stopReason: "end_turn" }, { retired: true });
          });

        assert.equal(
          yield* runRetired([
            [USER_INPUT, 3, 0, Buffer.from("Continue")],
            [PLANNER_RESPONSE, 3, 0, finalPlannerPayload],
          ]),
          "completed",
        );
        assert.isUndefined(
          yield* runRetired([
            [USER_INPUT, 3, 0, Buffer.from("Run command")],
            [PLANNER_RESPONSE, 3, 0, toolCallPlannerPayload],
          ]),
          "a DONE planner response that issued tool calls has not finished the turn",
        );
        assert.equal(
          yield* runRetired([
            [USER_INPUT, 3, 0, Buffer.from("Still thinking")],
            [PLANNER_RESPONSE, 2, 0, finalPlannerPayload],
          ]),
          "in_progress",
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("readAntigravityContextVersion", () => {
  it.effect(
    "tracks max completed checkpoint idx with file identity even when later steps follow",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profileDirectory = yield* fs.makeTempDirectoryScoped();
        const sessionId = "c9f1d204-8b11-4f4c-9f2a-1e8b3c7d6e5f";
        const conversations = path.join(profileDirectory, "antigravity-acp", "conversations");
        const dbPath = path.join(conversations, `${sessionId}.db`);

        // Missing antigravity-acp / conversations / DB under a valid profile means no checkpoint yet.
        assert.isNull(yield* readAntigravityContextVersion(profileDirectory, sessionId));
        yield* fs.makeDirectory(conversations, { recursive: true });
        assert.isNull(yield* readAntigravityContextVersion(profileDirectory, sessionId));

        const writeSteps = (rows: ReadonlyArray<readonly [number, number, number | null]>) => {
          const database = new NodeSqlite.DatabaseSync(dbPath);
          try {
            database.exec(
              "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB)",
            );
            const insert = database.prepare(
              "INSERT OR REPLACE INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)",
            );
            for (const [idx, type, status] of rows) {
              insert.run(idx, type, status, Buffer.from("step"));
            }
          } finally {
            database.close();
          }
        };

        // Non-checkpoint steps and non-DONE checkpoints do not produce a checkpoint version.
        writeSteps([
          [0, USER_INPUT, STATUS_DONE],
          [1, PLANNER_RESPONSE, STATUS_DONE],
          [2, CHECKPOINT, STATUS_RUNNING],
          [3, CHECKPOINT, STATUS_ERROR],
          [4, CHECKPOINT, null],
        ]);
        assert.isNull(yield* readAntigravityContextVersion(profileDirectory, sessionId));

        // Completed checkpoint followed by subsequent steps still reports max completed checkpoint idx.
        writeSteps([
          [5, CHECKPOINT, STATUS_DONE],
          [6, PLANNER_RESPONSE, STATUS_DONE],
          [7, TOOL, STATUS_DONE],
          [8, PLANNER_RESPONSE, STATUS_DONE],
          [9, USER_INPUT, STATUS_DONE],
          [10, PLANNER_RESPONSE, STATUS_DONE],
        ]);
        const v1 = yield* readAntigravityContextVersion(profileDirectory, sessionId);
        assert.isString(v1);
        assert.isTrue(v1!.endsWith(":5"), `expected version ending in :5, got ${v1}`);
        // Repeated reads return the exact same token.
        assert.equal(yield* readAntigravityContextVersion(profileDirectory, sessionId), v1);

        // An in-progress later checkpoint does not advance the version until it becomes DONE.
        writeSteps([[11, CHECKPOINT, STATUS_RUNNING]]);
        assert.equal(yield* readAntigravityContextVersion(profileDirectory, sessionId), v1);

        writeSteps([
          [11, CHECKPOINT, STATUS_DONE],
          [12, PLANNER_RESPONSE, STATUS_DONE],
          [13, TOOL, STATUS_DONE],
        ]);
        const v2 = yield* readAntigravityContextVersion(profileDirectory, sessionId);
        assert.isString(v2);
        assert.notEqual(v2, v1);
        assert.isTrue(v2!.endsWith(":11"), `expected version ending in :11, got ${v2}`);

        // Replacing the DB with a new file (different inode) changes the file-identity token.
        const replacementPath = path.join(conversations, `${sessionId}.replacement.db`);
        const replacementDb = new NodeSqlite.DatabaseSync(replacementPath);
        try {
          replacementDb.exec(
            "CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB)",
          );
          replacementDb
            .prepare("INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)")
            .run(11, CHECKPOINT, STATUS_DONE, Buffer.from("step"));
        } finally {
          replacementDb.close();
        }
        yield* fs.rename(replacementPath, dbPath);
        const v2Replaced = yield* readAntigravityContextVersion(profileDirectory, sessionId);
        assert.isString(v2Replaced);
        assert.isTrue(v2Replaced!.endsWith(":11"));
        assert.notEqual(v2Replaced, v2);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "degrades safely to undefined for invalid session ids, symlinks, missing schema, locked or corrupt DBs",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profileDirectory = yield* fs.makeTempDirectoryScoped();
        const conversations = path.join(profileDirectory, "antigravity-acp", "conversations");
        yield* fs.makeDirectory(conversations, { recursive: true });

        // Invalid session id or nonexistent profile root.
        assert.isUndefined(yield* readAntigravityContextVersion(profileDirectory, "../escape"));
        assert.isUndefined(yield* readAntigravityContextVersion(profileDirectory, ""));
        assert.isUndefined(
          yield* readAntigravityContextVersion(
            path.join(profileDirectory, "missing-profile"),
            "valid-session-1",
          ),
        );

        // Missing steps table.
        const noTableId = "session-no-table";
        const noTableDb = new NodeSqlite.DatabaseSync(path.join(conversations, `${noTableId}.db`));
        try {
          noTableDb.exec("CREATE TABLE other (id INTEGER PRIMARY KEY)");
        } finally {
          noTableDb.close();
        }
        assert.isUndefined(yield* readAntigravityContextVersion(profileDirectory, noTableId));

        // Missing status column.
        const noStatusId = "session-no-status";
        const noStatusDb = new NodeSqlite.DatabaseSync(
          path.join(conversations, `${noStatusId}.db`),
        );
        try {
          noStatusDb.exec(
            "CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB)",
          );
          noStatusDb
            .prepare("INSERT INTO steps VALUES (?, ?, ?)")
            .run(0, CHECKPOINT, Buffer.from(""));
        } finally {
          noStatusDb.close();
        }
        assert.isUndefined(yield* readAntigravityContextVersion(profileDirectory, noStatusId));

        // Corrupt (non-SQLite) database file.
        const corruptId = "session-corrupt";
        yield* fs.writeFileString(
          path.join(conversations, `${corruptId}.db`),
          "not a sqlite database",
        );
        assert.isUndefined(yield* readAntigravityContextVersion(profileDirectory, corruptId));

        // Locked database (another connection holds EXCLUSIVE lock).
        const lockedId = "session-locked";
        const lockedPath = path.join(conversations, `${lockedId}.db`);
        const lockedDb = new NodeSqlite.DatabaseSync(lockedPath);
        try {
          lockedDb.exec(
            "CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER)",
          );
          lockedDb.prepare("INSERT INTO steps VALUES (?, ?, ?)").run(2, CHECKPOINT, STATUS_DONE);
          lockedDb.exec("BEGIN EXCLUSIVE");
          assert.isUndefined(yield* readAntigravityContextVersion(profileDirectory, lockedId));
          lockedDb.exec("COMMIT");
        } finally {
          lockedDb.close();
        }
        // Once unlocked, reading succeeds cleanly.
        const unlockedVersion = yield* readAntigravityContextVersion(profileDirectory, lockedId);
        assert.isString(unlockedVersion);
        assert.isTrue(unlockedVersion!.endsWith(":2"));

        // Symlinked DB pointing to a valid DB is rejected.
        const symlinkId = "session-symlink";
        yield* fs.symlink(lockedPath, path.join(conversations, `${symlinkId}.db`));
        assert.isUndefined(yield* readAntigravityContextVersion(profileDirectory, symlinkId));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "protects native retries as in_progress, classifies mid-stream 400 retryable, and fails fast on permanent 400/401/403",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profileDirectory = yield* fs.makeTempDirectoryScoped();
        const sessionId = "d0a4b9c1-7a52-4c11-9d21-6e3f8a1b4c5d";
        const conversations = path.join(profileDirectory, "antigravity-acp", "conversations");
        yield* fs.makeDirectory(conversations, { recursive: true });
        let nextIndex = 0;
        const runCase = (steps: ReadonlyArray<readonly [number, number, Uint8Array]>) =>
          Effect.gen(function* () {
            const check = yield* watchAntigravityPromptOutcome(profileDirectory, sessionId);
            const database = new NodeSqlite.DatabaseSync(
              path.join(conversations, `${sessionId}.db`),
            );
            try {
              database.exec(
                "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB)",
              );
              const insert = database.prepare("INSERT INTO steps VALUES (?, ?, ?, ?)");
              for (const [type, status, payload] of steps) {
                insert.run(nextIndex++, type, status, payload);
              }
            } finally {
              database.close();
            }
            return yield* check({ stopReason: "end_turn" });
          });

        // 1. Native retry backoff in progress -> "in_progress" (never prematurely settled/killed).
        assert.equal(
          yield* runCase([
            [USER_INPUT, 3, Buffer.from("Work")],
            [
              ERROR_MESSAGE,
              3,
              Buffer.from("API error (attempt 1): HTTP 503 Service Unavailable: retrying in 4s"),
            ],
          ]),
          "in_progress",
        );

        // 2. Native retry exhausted -> retryable provider_error for outer bounded retry.
        const exhausted503 = yield* runCase([
          [USER_INPUT, 3, Buffer.from("Work")],
          [
            ERROR_MESSAGE,
            3,
            Buffer.from(
              "API error (attempt 5): HTTP 503 Service Unavailable: upstream down. Agent execution terminated due to error.",
            ),
          ],
        ]);
        assert.isObject(exhausted503);
        if (typeof exhausted503 === "object" && exhausted503 !== null) {
          assert.equal(exhausted503.failure.class, "provider_error");
          assert.equal(exhausted503.failure.retryable, true);
        }

        // 3. Mid-stream 400 after model answered (without permanent schema/context cause) -> retryable!
        const midStream400 = yield* runCase([
          [USER_INPUT, 3, Buffer.from("Work")],
          [PLANNER_RESPONSE, 3, Buffer.from("partial answer")],
          [
            ERROR_MESSAGE,
            3,
            Buffer.from(
              "Error 400, Message: stream truncated mid-response, Status: INVALID_ARGUMENT",
            ),
          ],
        ]);
        assert.isObject(midStream400);
        if (typeof midStream400 === "object" && midStream400 !== null) {
          assert.equal(midStream400.failure.class, "provider_error");
          assert.equal(midStream400.failure.retryable, true);
        }

        // 4. Pre-model 400 & permanent context-length 400 -> Fail-Fast (validation_error, retryable: false).
        const preModel400 = yield* runCase([
          [USER_INPUT, 3, Buffer.from("Work")],
          [
            ERROR_MESSAGE,
            3,
            Buffer.from("Error 400, Message: bad request before model, Status: INVALID_ARGUMENT"),
          ],
        ]);
        assert.isObject(preModel400);
        if (typeof preModel400 === "object" && preModel400 !== null) {
          assert.equal(preModel400.failure.class, "provider_error");
          assert.equal(preModel400.failure.retryable, false);
        }
        const permanentCtx400 = yield* runCase([
          [USER_INPUT, 3, Buffer.from("Work")],
          [PLANNER_RESPONSE, 3, Buffer.from("partial")],
          [
            ERROR_MESSAGE,
            3,
            Buffer.from(
              "Error 400, Message: maximum context length exceeded, Status: INVALID_ARGUMENT",
            ),
          ],
        ]);
        assert.isObject(permanentCtx400);
        if (typeof permanentCtx400 === "object" && permanentCtx400 !== null) {
          assert.equal(permanentCtx400.failure.class, "provider_error");
          assert.equal(permanentCtx400.failure.retryable, false);
        }

        // 5. Auth 401/403 -> Fail-Fast (permission_error, retryable: false).
        const auth401 = yield* runCase([
          [USER_INPUT, 3, Buffer.from("Work")],
          [
            ERROR_MESSAGE,
            3,
            Buffer.from("Error 401, Message: invalid credentials, Status: UNAUTHENTICATED"),
          ],
        ]);
        assert.isObject(auth401);
        if (typeof auth401 === "object" && auth401 !== null) {
          assert.equal(auth401.failure.class, "permission_error");
          assert.equal(auth401.failure.retryable, false);
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
