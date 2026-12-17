import * as NodeSqlite from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type * as EffectAcpSchema from "effect-acp/compat";
import type { OrchestrationV2ProviderFailure } from "@t3tools/contracts";

import {
  type AntigravityPromptOutcome,
  type AntigravityPromptOutcomeFailure,
  getAntigravityOutcomeDetails,
  inspectAntigravitySideEffectRisk,
  readAntigravityContextVersion,
  watchAntigravityContinuationOutcome,
  watchAntigravityPromptOutcome,
} from "./AntigravityTurnOutcome.ts";

const USER_INPUT = 14;
const PLANNER_RESPONSE = 15;
const TOOL = 8;
const ERROR_MESSAGE = 17;
const CHECKPOINT = 23;
const SYSTEM_MESSAGE = 101;
const STATUS_RUNNING = 2;
const STATUS_DONE = 3;
const STATUS_ERROR = 4;
const STATUS_CANCELED = 6;
const STATUS_STEP_ERROR = 7;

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
const failureOf = (
  outcome: AntigravityPromptOutcome,
): AntigravityPromptOutcomeFailure | undefined => {
  if (outcome === "completed") return assert.fail("expected no completed outcome");
  if (typeof outcome === "object" && outcome !== null && "state" in outcome) {
    return assert.fail(`expected failure or undefined, got state ${outcome.state}`);
  }
  return outcome;
};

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
        assert.deepEqual(
          yield* runRetired([
            [USER_INPUT, 3, 0, Buffer.from("Run command")],
            [PLANNER_RESPONSE, 3, 0, toolCallPlannerPayload],
          ]),
          { state: "in_progress", reason: "running", lastStepIndex: 3 },
          "a DONE planner response that issued tool calls has not finished the turn",
        );
        assert.deepEqual(
          yield* runRetired([
            [USER_INPUT, 3, 0, Buffer.from("Still thinking")],
            [PLANNER_RESPONSE, 2, 0, finalPlannerPayload],
          ]),
          { state: "in_progress", reason: "running", lastStepIndex: 5 },
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "classifies 503 native retry, exhausted/canceled errors, continuation cursors, historical errors, and locked DBs",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profileDirectory = yield* fs.makeTempDirectoryScoped();
        const sessionId = "d7e8f9a0-1234-4567-89ab-cdef01234567";
        const conversations = path.join(profileDirectory, "antigravity-acp", "conversations");
        yield* fs.makeDirectory(conversations, { recursive: true });
        const dbPath = path.join(conversations, `${sessionId}.db`);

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
        const finalPlannerPayload = (text: string) =>
          protoField(20, protoField(1, Buffer.from(text)));
        const writeSteps = (rows: ReadonlyArray<readonly [number, number, number, Uint8Array]>) => {
          const database = new NodeSqlite.DatabaseSync(dbPath);
          try {
            database.exec(
              "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_format INTEGER, step_payload BLOB)",
            );
            const stmt = database.prepare("INSERT OR REPLACE INTO steps VALUES (?, ?, ?, 0, ?)");
            for (const [idx, type, status, payload] of rows) {
              stmt.run(idx, type, status, payload);
            }
          } finally {
            database.close();
          }
        };

        const HTTP_503_ATTEMPT_1 = Buffer.from(
          "API error (attempt 1): transport error (Unavailable, HTTP 503): The service is currently unavailable. Please try again later.: UNAVAILABLE (code 503): The service is currently unavailable. Please try again later.",
        );
        const HTTP_503_TERMINATED = errorPayload(
          "UNAVAILABLE (code 503): The service is currently unavailable. Please try again later.",
        );

        // Turn 1 completes cleanly at idx 1.
        const turn1Check = yield* watchAntigravityPromptOutcome(profileDirectory, sessionId);
        writeSteps([
          [0, USER_INPUT, STATUS_DONE, Buffer.from("Start")],
          [1, PLANNER_RESPONSE, STATUS_DONE, finalPlannerPayload("Launched background task.")],
        ]);
        assert.isUndefined(yield* turn1Check({ stopReason: "end_turn" }));

        // Scenario 5 + Scenario 1: wake + 503 attempt 1 written BEFORE continuation takeover,
        // then native retry step 4 runs and succeeds -> error superseded by DONE planner response.
        writeSteps([
          [2, SYSTEM_MESSAGE, STATUS_DONE, Buffer.from("priority=MESSAGE_PRIORITY_HIGH wake")],
          [3, PLANNER_RESPONSE, STATUS_STEP_ERROR, Buffer.from("HTTP 503): Service unavailable.")],
          [4, ERROR_MESSAGE, STATUS_DONE, HTTP_503_ATTEMPT_1],
        ]);
        const cont1Check = yield* watchAntigravityContinuationOutcome(
          profileDirectory,
          sessionId,
          turn1Check,
        );
        const retryingBackoff = yield* cont1Check(
          { stopReason: "end_turn" },
          { continuation: true },
        );
        assert.isObject(retryingBackoff);
        assert.equal((retryingBackoff as { state?: string }).state, "in_progress");
        assert.equal((retryingBackoff as { reason?: string }).reason, "retrying");
        assert.equal((retryingBackoff as { lastStepIndex?: number }).lastStepIndex, 4);

        writeSteps([[5, PLANNER_RESPONSE, STATUS_RUNNING, finalPlannerPayload("Working")]]);
        const retryingRunning = yield* cont1Check(
          { stopReason: "end_turn" },
          { continuation: true },
        );
        assert.deepInclude(retryingRunning as Record<string, unknown>, {
          state: "in_progress",
          reason: "retrying",
          lastStepIndex: 5,
        });

        writeSteps([[5, PLANNER_RESPONSE, STATUS_DONE, finalPlannerPayload("Recovered!")]]);
        assert.equal(
          yield* cont1Check({ stopReason: "end_turn" }, { continuation: true }),
          "completed",
        );

        // Scenario 2a: PLANNER ERROR -> ERROR_MESSAGE 503 -> PLANNER CANCELED must fail explicitly
        // (regression for LIMIT 1 missing earlier ERROR_MESSAGE).
        const cont2Check = yield* watchAntigravityContinuationOutcome(
          profileDirectory,
          sessionId,
          cont1Check,
        );
        writeSteps([
          [6, SYSTEM_MESSAGE, STATUS_DONE, Buffer.from("priority=MESSAGE_PRIORITY_HIGH wake")],
          [7, PLANNER_RESPONSE, STATUS_STEP_ERROR, Buffer.from("HTTP 503): unavailable")],
          [8, ERROR_MESSAGE, STATUS_DONE, HTTP_503_ATTEMPT_1],
          [9, PLANNER_RESPONSE, STATUS_CANCELED, finalPlannerPayload("")],
        ]);
        const canceledAfterError = failureOf(
          yield* cont2Check({ stopReason: "end_turn" }, { continuation: true }),
        );
        assert.equal(canceledAfterError?.failure.code, "UNAVAILABLE");
        assert.equal(canceledAfterError?.failure.retryable, true);

        // Scenario 2b: native retries exhausted with "Agent execution terminated due to error."
        const cont3Check = yield* watchAntigravityContinuationOutcome(
          profileDirectory,
          sessionId,
          cont2Check,
        );
        writeSteps([
          [10, SYSTEM_MESSAGE, STATUS_DONE, Buffer.from("priority=MESSAGE_PRIORITY_HIGH wake")],
          [11, PLANNER_RESPONSE, STATUS_STEP_ERROR, Buffer.from("HTTP 503): unavailable")],
          [12, ERROR_MESSAGE, STATUS_DONE, HTTP_503_ATTEMPT_1],
          [13, ERROR_MESSAGE, STATUS_DONE, HTTP_503_TERMINATED],
        ]);
        const exhausted = failureOf(
          yield* cont3Check({ stopReason: "end_turn" }, { continuation: true }),
        );
        assert.equal(exhausted?.failure.code, "UNAVAILABLE");
        assert.equal(exhausted?.failure.retryable, true);

        // Scenario 4: historical errors above do NOT poison a subsequent healthy prompt.
        const turn4Check = yield* watchAntigravityPromptOutcome(profileDirectory, sessionId);
        writeSteps([
          [14, USER_INPUT, STATUS_DONE, Buffer.from("Fresh request")],
          [15, PLANNER_RESPONSE, STATUS_DONE, finalPlannerPayload("All good now.")],
        ]);
        assert.isUndefined(yield* turn4Check({ stopReason: "end_turn" }));

        // Scenario 8: temporarily locked SQLite returns indeterminate (unreadable), never completed;
        // once unlocked, the same check reads the real outcome.
        const turn5Check = yield* watchAntigravityPromptOutcome(profileDirectory, sessionId);
        writeSteps([
          [16, USER_INPUT, STATUS_DONE, Buffer.from("Check lock")],
          [17, PLANNER_RESPONSE, STATUS_DONE, finalPlannerPayload("After unlock.")],
        ]);
        const lockDb = new NodeSqlite.DatabaseSync(dbPath);
        try {
          lockDb.exec("BEGIN EXCLUSIVE");
          assert.deepEqual(yield* turn5Check({ stopReason: "end_turn" }, { continuation: true }), {
            state: "indeterminate",
            reason: "unreadable",
          });
          lockDb.exec("COMMIT");
        } finally {
          lockDb.close();
        }
        assert.equal(
          yield* turn5Check({ stopReason: "end_turn" }, { continuation: true }),
          "completed",
        );

        // Adversarial regression: normal prompt (not continuation) seeing API error (attempt 1)
        // EOF backoff must wait for native retry instead of immediately returning `continue`.
        const turn6Check = yield* watchAntigravityPromptOutcome(profileDirectory, sessionId);
        const EOF_ATTEMPT_1 = Buffer.from(
          'API error (attempt 1): request failed: Post "https://example.invalid/stream": EOF (retrying in 2s)',
        );
        writeSteps([
          [18, USER_INPUT, STATUS_DONE, Buffer.from("Normal prompt EOF backoff")],
          [19, PLANNER_RESPONSE, STATUS_DONE, finalPlannerPayload("Initial step")],
          [20, ERROR_MESSAGE, STATUS_DONE, EOF_ATTEMPT_1],
        ]);
        const normalBackoff = yield* turn6Check({ stopReason: "end_turn" });
        assert.deepInclude(normalBackoff as Record<string, unknown>, {
          state: "in_progress",
          reason: "retrying",
          lastStepIndex: 20,
        });

        // Adversarial regression: chronological error selection — an earlier EOF retry error
        // followed by a newer failed planner terminated with HTTP 400 must fail with HTTP 400,
        // NOT stick to the older EOF `retrying` state.
        writeSteps([
          [
            21,
            PLANNER_RESPONSE,
            STATUS_STEP_ERROR,
            errorPayload("HTTP 400): Request contains an invalid argument."),
          ],
        ]);
        const chronologicalFailure = failureOf(yield* turn6Check({ stopReason: "end_turn" }));
        assert.equal(chronologicalFailure?.failure.code, "HTTP_400");
        assert.equal(chronologicalFailure?.failure.retryable, false);

        // Adversarial regression: a trailing USER_INPUT starts a new request and must NOT inherit
        // an older HTTP 403 error from before the USER_INPUT boundary.
        const turn7Check = yield* watchAntigravityPromptOutcome(profileDirectory, sessionId);
        writeSteps([
          [22, ERROR_MESSAGE, STATUS_DONE, errorPayload("HTTP 403): Forbidden")],
          [23, USER_INPUT, STATUS_DONE, Buffer.from("New user prompt after 403")],
        ]);
        assert.isUndefined(yield* turn7Check({ stopReason: "end_turn" }));
        assert.deepEqual(yield* turn7Check({ stopReason: "end_turn" }, { continuation: true }), {
          state: "in_progress",
          reason: "pending_reply",
          lastStepIndex: 23,
        });

        // Adversarial regression: trailing CLEARED (5) steps after a final DONE PLANNER_RESPONSE
        // must not downgrade completion to `running`.
        const STATUS_CLEARED = 5;
        const turn8Check = yield* watchAntigravityPromptOutcome(profileDirectory, sessionId);
        writeSteps([
          [24, USER_INPUT, STATUS_DONE, Buffer.from("Complete then compact")],
          [25, PLANNER_RESPONSE, STATUS_DONE, finalPlannerPayload("All done.")],
          [26, CHECKPOINT, STATUS_CLEARED, Buffer.from("cleared")],
        ]);
        assert.equal(
          yield* turn8Check({ stopReason: "end_turn" }, { continuation: true }),
          "completed",
        );

        // Adversarial regression: first request with ONLY a failed PLANNER_RESPONSE HTTP 404 must
        // NOT count as `reachedModel` and must NOT grant `resumeWith: "continue"`.
        const turn9Check = yield* watchAntigravityPromptOutcome(profileDirectory, sessionId);
        writeSteps([
          [27, USER_INPUT, STATUS_DONE, Buffer.from("Bad model first request")],
          [
            28,
            PLANNER_RESPONSE,
            STATUS_STEP_ERROR,
            errorPayload("HTTP 404): Requested entity was not found."),
          ],
        ]);
        const firstRequest404 = failureOf(yield* turn9Check({ stopReason: "end_turn" }));
        assert.equal(firstRequest404?.failure.retryable, false);
        assert.isUndefined(firstRequest404?.resumeWith);

        // Adversarial regression: if the DB is locked at prompt start, reusing the prior trusted
        // baseline recovers cleanly once the lock clears.
        const lockAtStartDb = new NodeSqlite.DatabaseSync(dbPath);
        let lockedStartCheck: Awaited<
          ReturnType<typeof watchAntigravityPromptOutcome>
        > extends Effect.Effect<infer Check, any, any>
          ? Check
          : never;
        try {
          lockAtStartDb.exec("BEGIN EXCLUSIVE");
          lockedStartCheck = yield* watchAntigravityPromptOutcome(
            profileDirectory,
            sessionId,
            undefined,
            turn9Check,
          );
          assert.deepEqual(
            yield* lockedStartCheck({ stopReason: "end_turn" }, { continuation: true }),
            { state: "indeterminate", reason: "unreadable" },
          );
          lockAtStartDb.exec("COMMIT");
        } finally {
          lockAtStartDb.close();
        }
        writeSteps([
          [29, USER_INPUT, STATUS_DONE, Buffer.from("After initial lock")],
          [30, PLANNER_RESPONSE, STATUS_DONE, finalPlannerPayload("Recovered after start lock.")],
        ]);
        assert.equal(
          yield* lockedStartCheck({ stopReason: "end_turn" }, { continuation: true }),
          "completed",
        );

        // Adversarial regression: if the DB file identity changes before continuation, fail closed
        // as unreadable rather than adopting the replacement file's `max(idx)`.
        const replacementPath = path.join(conversations, `${sessionId}.replaced.db`);
        const replacementDb = new NodeSqlite.DatabaseSync(replacementPath);
        try {
          replacementDb.exec(
            "CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_format INTEGER, step_payload BLOB)",
          );
          replacementDb
            .prepare(
              "INSERT INTO steps (idx, step_type, status, step_format, step_payload) VALUES (?, ?, ?, ?, ?)",
            )
            .run(31, PLANNER_RESPONSE, STATUS_DONE, 0, finalPlannerPayload("Different inode"));
        } finally {
          replacementDb.close();
        }
        yield* fs.rename(replacementPath, dbPath);
        const identityChangedCheck = yield* watchAntigravityContinuationOutcome(
          profileDirectory,
          sessionId,
          lockedStartCheck,
        );
        assert.deepEqual(
          yield* identityChangedCheck({ stopReason: "end_turn" }, { continuation: true }),
          { state: "indeterminate", reason: "unreadable" },
        );

        // Round 2 adversarial regressions:
        // 1. Explicit native backoff (`retrying in <duration>`) is independent execution-state
        //    evidence even when the error format is unrecognized (`retryable: null`), and parses
        //    known backoff durations (e.g. 4s / 45s) into `retryAfterMillis`.
        const sessionId2 = "a1b2c3d4-5678-4abc-9def-0123456789ab";
        const dbPath2 = path.join(conversations, `${sessionId2}.db`);
        const writeSteps2 = (
          rows: ReadonlyArray<readonly [number, number, number, Uint8Array]>,
        ) => {
          const database = new NodeSqlite.DatabaseSync(dbPath2);
          try {
            database.exec(
              "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_format INTEGER, step_payload BLOB)",
            );
            const insert = database.prepare(
              "INSERT OR REPLACE INTO steps (idx, step_type, status, step_format, step_payload) VALUES (?, ?, ?, ?, ?)",
            );
            for (const [idx, type, status, payload] of rows) {
              insert.run(idx, type, status, 0, payload);
            }
          } finally {
            database.close();
          }
        };
        const backoffCheck = yield* watchAntigravityPromptOutcome(profileDirectory, sessionId2);
        writeSteps2([
          [0, USER_INPUT, STATUS_DONE, Buffer.from("Unknown format backoff")],
          [
            1,
            ERROR_MESSAGE,
            STATUS_DONE,
            Buffer.from("API error (attempt 1): HTTP 503, retrying in 4s"),
          ],
        ]);
        assert.deepInclude(
          (yield* backoffCheck({ stopReason: "end_turn" })) as Record<string, unknown>,
          {
            state: "in_progress",
            reason: "retrying",
            lastStepIndex: 1,
            retryAfterMillis: 4_000,
          },
        );
        writeSteps2([
          [
            2,
            ERROR_MESSAGE,
            STATUS_DONE,
            Buffer.from("API error (attempt 2): upstream socket closed, retrying in 4s"),
          ],
        ]);
        assert.deepInclude(
          (yield* backoffCheck({ stopReason: "end_turn" })) as Record<string, unknown>,
          {
            state: "in_progress",
            reason: "retrying",
            lastStepIndex: 2,
            retryAfterMillis: 4_000,
          },
        );
        writeSteps2([
          [
            3,
            ERROR_MESSAGE,
            STATUS_DONE,
            Buffer.from(
              'API error (attempt 1): request failed: Post "https://example.invalid/stream": EOF (retrying in 45s)',
            ),
          ],
        ]);
        assert.deepInclude(
          (yield* backoffCheck({ stopReason: "end_turn" })) as Record<string, unknown>,
          {
            state: "in_progress",
            reason: "retrying",
            lastStepIndex: 3,
            retryAfterMillis: 45_000,
          },
        );

        // 2. Low-priority SYSTEM_MESSAGE notices must NEVER mask a preceding RUNNING planner or
        //    high-priority wake, nor advance the consumed cursor past them.
        const lowPrioProfile = yield* fs.makeTempDirectoryScoped();
        const lowPrioConv = path.join(lowPrioProfile, "antigravity-acp", "conversations");
        yield* fs.makeDirectory(lowPrioConv, { recursive: true });
        const lowPrioSession = "b2c3d4e5-6789-4bcd-8ef0-123456789abc";
        const lowPrioDb = path.join(lowPrioConv, `${lowPrioSession}.db`);
        const writeLowPrio = (
          rows: ReadonlyArray<readonly [number, number, number, Uint8Array]>,
        ) => {
          const database = new NodeSqlite.DatabaseSync(lowPrioDb);
          try {
            database.exec(
              "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_format INTEGER, step_payload BLOB)",
            );
            const insert = database.prepare(
              "INSERT OR REPLACE INTO steps (idx, step_type, status, step_format, step_payload) VALUES (?, ?, ?, ?, ?)",
            );
            for (const [idx, type, status, payload] of rows) {
              insert.run(idx, type, status, 0, payload);
            }
          } finally {
            database.close();
          }
        };
        const lowPrioCheck1 = yield* watchAntigravityPromptOutcome(lowPrioProfile, lowPrioSession);
        writeLowPrio([
          [0, PLANNER_RESPONSE, STATUS_RUNNING, finalPlannerPayload("Still working")],
          [1, SYSTEM_MESSAGE, STATUS_DONE, Buffer.from("priority=MESSAGE_PRIORITY_LOW telemetry")],
        ]);
        assert.deepEqual(yield* lowPrioCheck1({ stopReason: "end_turn" }, { continuation: true }), {
          state: "in_progress",
          reason: "running",
          lastStepIndex: 0,
        });
        writeLowPrio([
          [0, PLANNER_RESPONSE, STATUS_DONE, finalPlannerPayload("Finished")],
          [2, SYSTEM_MESSAGE, STATUS_DONE, Buffer.from("priority=MESSAGE_PRIORITY_HIGH wake")],
          [3, SYSTEM_MESSAGE, STATUS_DONE, Buffer.from("priority=MESSAGE_PRIORITY_LOW notice")],
        ]);
        assert.deepEqual(yield* lowPrioCheck1({ stopReason: "end_turn" }, { continuation: true }), {
          state: "in_progress",
          reason: "pending_reply",
          lastStepIndex: 2,
        });
        // Standalone low-priority notice after a completed turn is a valid silent notification.
        writeLowPrio([[4, PLANNER_RESPONSE, STATUS_DONE, finalPlannerPayload("Done")]]);
        assert.equal(
          yield* lowPrioCheck1({ stopReason: "end_turn" }, { continuation: true }),
          "completed",
        );
        const lowPrioOnlyCheck = yield* watchAntigravityContinuationOutcome(
          lowPrioProfile,
          lowPrioSession,
          lowPrioCheck1,
        );
        writeLowPrio([
          [5, SYSTEM_MESSAGE, STATUS_DONE, Buffer.from("priority=MESSAGE_PRIORITY_LOW ping")],
        ]);
        assert.isUndefined(
          yield* lowPrioOnlyCheck({ stopReason: "end_turn" }, { continuation: true }),
        );

        // 3. Symlinked conversations directory fails closed as unreadable (never bypasses to
        //    typedOnly); a conversations directory created after prompt start is observed strictly.
        const symlinkProfile = yield* fs.makeTempDirectoryScoped();
        const outsideDir = yield* fs.makeTempDirectoryScoped();
        yield* fs.makeDirectory(path.join(symlinkProfile, "antigravity-acp"), { recursive: true });
        yield* fs.symlink(
          outsideDir,
          path.join(symlinkProfile, "antigravity-acp", "conversations"),
        );
        const symlinkCheck = yield* watchAntigravityPromptOutcome(symlinkProfile, sessionId2);
        assert.deepEqual(yield* symlinkCheck({ stopReason: "end_turn" }, { continuation: true }), {
          state: "indeterminate",
          reason: "unreadable",
        });

        const lateDirProfile = yield* fs.makeTempDirectoryScoped();
        const lateCheck = yield* watchAntigravityPromptOutcome(lateDirProfile, sessionId2);
        const lateConv = path.join(lateDirProfile, "antigravity-acp", "conversations");
        yield* fs.makeDirectory(lateConv, { recursive: true });
        assert.deepEqual(yield* lateCheck({ stopReason: "end_turn" }, { continuation: true }), {
          state: "indeterminate",
          reason: "missing",
        });

        // 4. Protobuf field tags following an explicit backoff duration (e.g. 0x32 = '2' + length)
        //    do not strip or corrupt `retryAfterMillis`.
        const protoBackoffProfile = yield* fs.makeTempDirectoryScoped();
        const protoBackoffConv = path.join(protoBackoffProfile, "antigravity-acp", "conversations");
        yield* fs.makeDirectory(protoBackoffConv, { recursive: true });
        const protoBackoffSession = "33333333-4444-5555-6666-777777777777";
        const protoBackoffDb = path.join(protoBackoffConv, `${protoBackoffSession}.db`);
        const protoCheck = yield* watchAntigravityPromptOutcome(
          protoBackoffProfile,
          protoBackoffSession,
        );
        const writeProtoStep = (idx: number, payload: Buffer) => {
          const database = new NodeSqlite.DatabaseSync(protoBackoffDb);
          try {
            database.exec(
              "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB)",
            );
            database
              .prepare("INSERT OR REPLACE INTO steps VALUES (?, ?, ?, ?)")
              .run(idx, ERROR_MESSAGE, STATUS_DONE, payload);
          } finally {
            database.close();
          }
        };
        writeProtoStep(
          0,
          Buffer.from(
            'API error (attempt 1): request failed: Post "https://example.invalid/stream": EOF, retrying in 45s2&419c72e6-5854-4d01-8691-a181bc37a8e0-1',
          ),
        );
        const protoRes1 = yield* protoCheck({ stopReason: "end_turn" }, { continuation: true });
        assert.isTrue(
          typeof protoRes1 === "object" &&
            protoRes1 !== null &&
            "state" in protoRes1 &&
            protoRes1.state === "in_progress" &&
            protoRes1.reason === "retrying" &&
            protoRes1.retryAfterMillis === 45_000,
          `expected 45000ms retryAfterMillis with 0x32+'&' suffix, got ${JSON.stringify(protoRes1)}`,
        );
        writeProtoStep(
          1,
          Buffer.from(
            "API error (attempt 2): upstream socket closed, retrying in 45s2s-trailing-proto-bytes",
          ),
        );
        const protoRes2 = yield* protoCheck({ stopReason: "end_turn" }, { continuation: true });
        assert.isTrue(
          typeof protoRes2 === "object" &&
            protoRes2 !== null &&
            "state" in protoRes2 &&
            protoRes2.state === "in_progress" &&
            protoRes2.reason === "retrying" &&
            protoRes2.retryAfterMillis === 45_000,
          `expected 45000ms retryAfterMillis with 0x32+'s' suffix, got ${JSON.stringify(protoRes2)}`,
        );

        // 5. Configured profile where conversations/ never existed returns indeterminate/missing
        //    on continuation rather than silently returning undefined.
        const noConvProfile = yield* fs.makeTempDirectoryScoped();
        const noConvContinuation = yield* watchAntigravityContinuationOutcome(
          noConvProfile,
          sessionId2,
        );
        assert.deepEqual(
          yield* noConvContinuation({ stopReason: "end_turn" }, { continuation: true }),
          {
            state: "indeterminate",
            reason: "missing",
          },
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

  describe("Slice C resilience contracts", () => {
    it.effect(
      "inspectAntigravitySideEffectRisk detects step 132, 127, oversized payloads, and unknown step formats",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const profileDirectory = yield* fs.makeTempDirectoryScoped();
          const conversations = path.join(profileDirectory, "antigravity-acp", "conversations");
          yield* fs.makeDirectory(conversations, { recursive: true });
          const writeDb = (
            sessionId: string,
            rows: ReadonlyArray<{
              idx: number;
              type: number;
              status?: number;
              payload: Uint8Array;
              format?: number;
            }>,
          ) => {
            const database = new NodeSqlite.DatabaseSync(
              path.join(conversations, `${sessionId}.db`),
            );
            try {
              database.exec(
                "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB, step_format INTEGER)",
              );
              const insert = database.prepare("INSERT INTO steps VALUES (?, ?, ?, ?, ?)");
              for (const row of rows) {
                insert.run(
                  row.idx,
                  row.type,
                  row.status ?? STATUS_DONE,
                  row.payload,
                  row.format ?? 0,
                );
              }
            } finally {
              database.close();
            }
          };

          const safeId = "11111111-1111-4111-8111-111111111111";
          writeDb(safeId, [
            { idx: 0, type: USER_INPUT, payload: Buffer.from("hello") },
            {
              idx: 1,
              type: PLANNER_RESPONSE,
              payload: Buffer.from([0xa2, 0x01, 0x02, 0x08, 0x01]),
            },
          ]);
          assert.strictEqual(
            yield* inspectAntigravitySideEffectRisk({ profileDirectory, sessionId: safeId }),
            "none",
          );

          const step132Id = "22222222-2222-4222-8222-222222222222";
          writeDb(step132Id, [
            { idx: 0, type: USER_INPUT, payload: Buffer.from("run") },
            { idx: 1, type: 132, payload: Buffer.from("side effect step") },
          ]);
          assert.strictEqual(
            yield* inspectAntigravitySideEffectRisk({ profileDirectory, sessionId: step132Id }),
            "unconfirmed_or_present",
          );

          const subagentStepId = "33333333-3333-4333-8333-333333333333";
          writeDb(subagentStepId, [
            { idx: 0, type: USER_INPUT, payload: Buffer.from("spawn") },
            { idx: 1, type: 127, payload: Buffer.from("invoke subagent") },
          ]);
          assert.strictEqual(
            yield* inspectAntigravitySideEffectRisk({
              profileDirectory,
              sessionId: subagentStepId,
            }),
            "unconfirmed_or_present",
          );

          const unknownFormatId = "44444444-4444-4444-8444-444444444444";
          writeDb(unknownFormatId, [
            { idx: 0, type: PLANNER_RESPONSE, payload: Buffer.from("compressed"), format: 99 },
          ]);
          assert.strictEqual(
            yield* inspectAntigravitySideEffectRisk({
              profileDirectory,
              sessionId: unknownFormatId,
            }),
            "unconfirmed_or_present",
          );

          const oversizedId = "55555555-5555-4555-8555-555555555555";
          writeDb(oversizedId, [
            { idx: 0, type: PLANNER_RESPONSE, payload: Buffer.alloc(1024 * 1024 + 16, 0x61) },
          ]);
          assert.strictEqual(
            yield* inspectAntigravitySideEffectRisk({
              profileDirectory,
              sessionId: oversizedId,
            }),
            "unconfirmed_or_present",
          );
        }).pipe(Effect.provide(NodeServices.layer)),
    );

    it.effect(
      "classifies short RetryInfo <=5m as automatic short_backoff, >5m as non-automatic usage_limit, and shares errorAnchors",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const profileDirectory = yield* fs.makeTempDirectoryScoped();
          const conversations = path.join(profileDirectory, "antigravity-acp", "conversations");
          yield* fs.makeDirectory(conversations, { recursive: true });
          const sessionId = "66666666-6666-4666-8666-666666666666";
          const dbPath = path.join(conversations, `${sessionId}.db`);
          const append = (steps: ReadonlyArray<readonly [number, number, number, Uint8Array]>) => {
            const database = new NodeSqlite.DatabaseSync(dbPath);
            try {
              database.exec(
                "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB)",
              );
              const insert = database.prepare("INSERT INTO steps VALUES (?, ?, ?, ?)");
              for (const [idx, type, status, payload] of steps)
                insert.run(idx, type, status, payload);
            } finally {
              database.close();
            }
          };

          // 1. Google RetryInfo retryDelay:42s -> details.retryAfterMillis === 42_000 & usage_limit
          append([[0, USER_INPUT, STATUS_DONE, Buffer.from("turn 1")]]);
          const check1 = yield* watchAntigravityPromptOutcome(profileDirectory, sessionId);
          append([[1, ERROR_MESSAGE, STATUS_ERROR, RATE_LIMIT_ERROR]]);
          const out1 = yield* check1({ stopReason: "end_turn" });
          const f1 = failureOf(out1);
          assert.strictEqual(f1?.failure.class, "usage_limit");
          assert.isString(f1?.failure.resetAt);
          const details1 = getAntigravityOutcomeDetails(out1);
          assert.strictEqual(details1.retryAfterMillis, 42_000);
          assert.strictEqual(details1.sideEffectRisk, "none");

          // 2. Shared errorAnchors across second checker keeps monotonic resetAt for STATUS_QUOTA_ERROR (4m42s)
          append([[2, USER_INPUT, STATUS_DONE, Buffer.from("turn 2")]]);
          const check2a = yield* watchAntigravityPromptOutcome(profileDirectory, sessionId);
          const check2b = yield* watchAntigravityPromptOutcome(
            profileDirectory,
            sessionId,
            check2a,
          );
          append([[3, ERROR_MESSAGE, STATUS_ERROR, STATUS_QUOTA_ERROR]]);
          const out2a = yield* check2a({ stopReason: "end_turn" });
          const out2b = yield* check2b({ stopReason: "end_turn" });
          const f2a = failureOf(out2a);
          const f2b = failureOf(out2b);
          assert.strictEqual(f2a?.failure.resetAt, f2b?.failure.resetAt);
          const details2 = getAntigravityOutcomeDetails(out2a);
          assert.strictEqual(details2.retryAfterMillis, (4 * 60 + 42) * 1000);

          // 3. Reset delay > 5m (600s) is excluded from short-backoff auto-continue (Tier C handles it)
          append([[4, USER_INPUT, STATUS_DONE, Buffer.from("turn 3")]]);
          const check3 = yield* watchAntigravityPromptOutcome(profileDirectory, sessionId);
          append([
            [
              5,
              ERROR_MESSAGE,
              STATUS_ERROR,
              errorPayload(
                "Error 429, Message: Rate limit exceeded., Status: RESOURCE_EXHAUSTED, Details: [map[@type:type.googleapis.com/google.rpc.RetryInfo retryDelay:600s]]",
              ),
            ],
          ]);
          const out3 = yield* check3({ stopReason: "end_turn" });
          const details3 = getAntigravityOutcomeDetails(out3);
          assert.strictEqual(details3.retryAfterMillis, 600_000);
          assert.strictEqual(details3.resumeWithContinue, false);

          // 4. 502 Bad Gateway & Stream idle timeout (with reachedModel PLANNER_RESPONSE) set resumeWithContinue
          append([[6, USER_INPUT, STATUS_DONE, Buffer.from("turn 4")]]);
          const check4 = yield* watchAntigravityPromptOutcome(profileDirectory, sessionId);
          append([
            [7, PLANNER_RESPONSE, STATUS_RUNNING, Buffer.from("partial")],
            [8, ERROR_MESSAGE, STATUS_ERROR, BAD_GATEWAY_ERROR],
          ]);
          const out4 = yield* check4({ stopReason: "end_turn" });
          assert.strictEqual(failureOf(out4)?.resumeWith, "continue");
          assert.strictEqual(getAntigravityOutcomeDetails(out4).resumeWithContinue, true);

          append([[9, USER_INPUT, STATUS_DONE, Buffer.from("turn 5")]]);
          const check5 = yield* watchAntigravityPromptOutcome(profileDirectory, sessionId);
          append([
            [10, PLANNER_RESPONSE, STATUS_DONE, Buffer.from("partial")],
            [11, ERROR_MESSAGE, STATUS_ERROR, STREAM_IDLE_TIMEOUT_ERROR],
          ]);
          const out5 = yield* check5({ stopReason: "end_turn" });
          assert.strictEqual(failureOf(out5)?.resumeWith, "continue");
          assert.strictEqual(getAntigravityOutcomeDetails(out5).resumeWithContinue, true);
        }).pipe(Effect.provide(NodeServices.layer)),
    );

    it.effect(
      "cleans protobuf length prefixes from gRPC statuses and allows bounded resume only for mid-stream 400 INVALID_ARGUMENT",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const profileDirectory = yield* fs.makeTempDirectoryScoped();
          const conversations = path.join(profileDirectory, "antigravity-acp", "conversations");
          yield* fs.makeDirectory(conversations, { recursive: true });
          const sessionId = "77777777-7777-4777-8777-777777777777";
          const dbPath = path.join(conversations, `${sessionId}.db`);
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
          const append = (rows: ReadonlyArray<readonly [number, number, number, Uint8Array]>) => {
            const database = new NodeSqlite.DatabaseSync(dbPath);
            try {
              database.exec(
                "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_format INTEGER, step_payload BLOB)",
              );
              const insert = database.prepare("INSERT INTO steps VALUES (?, ?, ?, 0, ?)");
              for (const [idx, type, status, payload] of rows) {
                insert.run(idx, type, status, payload);
              }
            } finally {
              database.close();
            }
          };

          // 66-byte message -> varint length byte is 0x42 ('B'), previously captured as BINVALID_ARGUMENT.
          const prefixedInvalidArg = Buffer.concat([
            Buffer.from("\n(Agent execution terminated due to error.\u0012"),
            Buffer.from([0x42]),
            Buffer.from("INVALID_ARGUMENT (code 400): Request contains an invalid argument."),
          ]);
          // 79-byte message -> varint length byte is 0x4f ('O'), previously captured as OFAILED_PRECONDITION.
          const prefixedFailedPrecondition = Buffer.concat([
            Buffer.from("\n(Agent execution terminated due to error.\u0012"),
            Buffer.from([0x4f]),
            Buffer.from(
              "FAILED_PRECONDITION (code 400): User location is not supported for the API use.",
            ),
          ]);
          const streamedPlannerErrorPayload = Buffer.concat([
            protoField(
              20,
              Buffer.concat([
                protoField(3, Buffer.from("Checking scheduled tasks...")),
                protoField(7, protoField(2, Buffer.from("call_mcp_tool"))),
              ]),
            ),
            protoField(
              31,
              protoField(
                2,
                Buffer.from(
                  "transport error (InvalidArgument, HTTP 400): Request contains an invalid argument.: INVALID_ARGUMENT (code 400): Request contains an invalid argument.",
                ),
              ),
            ),
          ]);
          const donePlannerPayload = protoField(20, protoField(1, Buffer.from("Step 1 done.")));

          // 1. Mid-stream 400 INVALID_ARGUMENT after thinking+tool_call streamed in failed planner -> recoverable
          append([[0, USER_INPUT, STATUS_DONE, Buffer.from("turn 1")]]);
          const checkMidStream = yield* watchAntigravityPromptOutcome(profileDirectory, sessionId);
          append([
            [1, PLANNER_RESPONSE, STATUS_STEP_ERROR, streamedPlannerErrorPayload],
            [2, ERROR_MESSAGE, STATUS_DONE, prefixedInvalidArg],
          ]);
          const midOut = yield* checkMidStream({ stopReason: "end_turn" });
          const midFailure = failureOf(midOut);
          assert.deepEqual(midFailure, {
            failure: {
              class: "provider_error",
              message: "Request contains an invalid argument.",
              code: "INVALID_ARGUMENT",
              retryable: true,
            },
            threadDisposition: "reusable",
            resumeWith: "continue",
          });
          assert.strictEqual(getAntigravityOutcomeDetails(midOut).resumeWithContinue, true);

          // 2. Pre-flight 400 INVALID_ARGUMENT (no streamed output on failing planner, even if an earlier
          // planner step in the same turn succeeded) -> NOT retryable, clean INVALID_ARGUMENT code
          append([[3, USER_INPUT, STATUS_DONE, Buffer.from("turn 2")]]);
          const checkPreFlight = yield* watchAntigravityPromptOutcome(profileDirectory, sessionId);
          append([
            [4, PLANNER_RESPONSE, STATUS_DONE, donePlannerPayload],
            [5, PLANNER_RESPONSE, STATUS_STEP_ERROR, errorPayload("HTTP 400): bad request")],
            [6, ERROR_MESSAGE, STATUS_DONE, prefixedInvalidArg],
          ]);
          const preOut = yield* checkPreFlight({ stopReason: "end_turn" });
          const preFailure = failureOf(preOut);
          assert.strictEqual(preFailure?.failure.code, "INVALID_ARGUMENT");
          assert.strictEqual(preFailure?.failure.retryable, false);
          assert.isUndefined(preFailure?.resumeWith);
          assert.strictEqual(getAntigravityOutcomeDetails(preOut).resumeWithContinue, false);

          // 3. FAILED_PRECONDITION (400) even after streamed planner step -> NOT retryable, clean code
          append([[7, USER_INPUT, STATUS_DONE, Buffer.from("turn 3")]]);
          const checkPrecondition = yield* watchAntigravityPromptOutcome(
            profileDirectory,
            sessionId,
          );
          append([
            [8, PLANNER_RESPONSE, STATUS_STEP_ERROR, streamedPlannerErrorPayload],
            [9, ERROR_MESSAGE, STATUS_DONE, prefixedFailedPrecondition],
          ]);
          const preconditionFailure = failureOf(
            yield* checkPrecondition({ stopReason: "end_turn" }),
          );
          assert.strictEqual(preconditionFailure?.failure.code, "FAILED_PRECONDITION");
          assert.strictEqual(preconditionFailure?.failure.retryable, false);
          assert.isUndefined(preconditionFailure?.resumeWith);

          // 4. Permanent INVALID_ARGUMENT variants (context length, signature, thought_signature) -> NOT retryable
          append([[10, USER_INPUT, STATUS_DONE, Buffer.from("turn 4")]]);
          const checkPermanentVariants = yield* watchAntigravityPromptOutcome(
            profileDirectory,
            sessionId,
          );
          for (const [offset, errMsg] of [
            "INVALID_ARGUMENT (code 400): Request exceeds the maximum context length.",
            "INVALID_ARGUMENT (code 400): context_length_exceeded",
            "INVALID_ARGUMENT (code 400): Function call is missing a thought_signature in functionCall parts.",
            "INVALID_ARGUMENT (code 400): Invalid `signature` in `thinking` block",
          ].entries()) {
            const base = 11 + offset * 3;
            append([
              [base, USER_INPUT, STATUS_DONE, Buffer.from(`perm ${offset}`)],
              [base + 1, PLANNER_RESPONSE, STATUS_STEP_ERROR, streamedPlannerErrorPayload],
              [base + 2, ERROR_MESSAGE, STATUS_DONE, errorPayload(errMsg)],
            ]);
            const permFailure = failureOf(
              yield* checkPermanentVariants({ stopReason: "end_turn" }),
            );
            assert.strictEqual(permFailure?.failure.code, "INVALID_ARGUMENT");
            assert.strictEqual(permFailure?.failure.retryable, false);
            assert.isUndefined(permFailure?.resumeWith);
          }

          // 5. Old streamed failed planner must NOT bleed across intervening 503 or CANCELED planner
          const checkBoundary1 = yield* watchAntigravityPromptOutcome(profileDirectory, sessionId);
          append([
            [30, USER_INPUT, STATUS_DONE, Buffer.from("boundary 1")],
            [31, PLANNER_RESPONSE, STATUS_STEP_ERROR, streamedPlannerErrorPayload],
            [32, ERROR_MESSAGE, STATUS_DONE, errorPayload("UNAVAILABLE (code 503): Unavailable")],
            [33, PLANNER_RESPONSE, STATUS_CANCELED, Buffer.from("")],
            [34, ERROR_MESSAGE, STATUS_DONE, prefixedInvalidArg],
          ]);
          const boundary1Failure = failureOf(yield* checkBoundary1({ stopReason: "end_turn" }));
          assert.strictEqual(boundary1Failure?.failure.code, "INVALID_ARGUMENT");
          assert.strictEqual(boundary1Failure?.failure.retryable, false);
          assert.isUndefined(boundary1Failure?.resumeWith);

          const checkBoundary2 = yield* watchAntigravityPromptOutcome(profileDirectory, sessionId);
          append([
            [40, USER_INPUT, STATUS_DONE, Buffer.from("boundary 2")],
            [41, PLANNER_RESPONSE, STATUS_STEP_ERROR, streamedPlannerErrorPayload],
            [42, ERROR_MESSAGE, STATUS_DONE, errorPayload("UNAVAILABLE (code 503): Unavailable")],
            [43, ERROR_MESSAGE, STATUS_DONE, prefixedInvalidArg],
          ]);
          const boundary2Failure = failureOf(yield* checkBoundary2({ stopReason: "end_turn" }));
          assert.strictEqual(boundary2Failure?.failure.code, "INVALID_ARGUMENT");
          assert.strictEqual(boundary2Failure?.failure.retryable, false);
          assert.isUndefined(boundary2Failure?.resumeWith);

          // 5b. NATIVE_RETRY_ATTEMPT ("API error (attempt 1)... 503") must NOT let earlier 503
          // streamed planner bleed into a later 400 error (normal or continuation check).
          const http503Attempt1 = Buffer.from(
            "API error (attempt 1): transport error (Unavailable, HTTP 503): The service is currently unavailable. Please try again later.: UNAVAILABLE (code 503): The service is currently unavailable. Please try again later.",
          );
          append([[44, USER_INPUT, STATUS_DONE, Buffer.from("boundary 3")]]);
          const checkBoundary3 = yield* watchAntigravityPromptOutcome(profileDirectory, sessionId);
          const checkBoundary3ContAnchor = yield* watchAntigravityPromptOutcome(
            profileDirectory,
            sessionId,
          );
          append([
            [45, PLANNER_RESPONSE, STATUS_STEP_ERROR, streamedPlannerErrorPayload],
            [46, ERROR_MESSAGE, STATUS_DONE, http503Attempt1],
            [47, ERROR_MESSAGE, STATUS_DONE, prefixedInvalidArg],
          ]);
          const boundary3Failure = failureOf(yield* checkBoundary3({ stopReason: "end_turn" }));
          assert.strictEqual(boundary3Failure?.failure.code, "INVALID_ARGUMENT");
          assert.strictEqual(boundary3Failure?.failure.retryable, false);
          assert.isUndefined(boundary3Failure?.resumeWith);
          const boundary3ContCheck = yield* watchAntigravityContinuationOutcome(
            profileDirectory,
            sessionId,
            checkBoundary3ContAnchor,
          );
          const boundary3ContFailure = failureOf(
            yield* boundary3ContCheck({ stopReason: "end_turn" }, { continuation: true }),
          );
          assert.strictEqual(boundary3ContFailure?.failure.code, "INVALID_ARGUMENT");
          assert.strictEqual(boundary3ContFailure?.failure.retryable, false);
          assert.isUndefined(boundary3ContFailure?.resumeWith);

          // 6. 95-byte protobuf string field (varint length byte = 0x5f '_') must decode cleanly
          // at protobuf boundary without polluting status code as `_INVALID_ARGUMENT`.
          const ninetyFiveByteInvalidArg =
            "INVALID_ARGUMENT (code 400): Request contains an invalid argument from upstream stream abort!!!";
          assert.strictEqual(ninetyFiveByteInvalidArg.length, 0x5f);
          const protobufLen5fInvalidArg = Buffer.concat([
            protoField(1, Buffer.from("Agent execution terminated due to error.")),
            protoField(2, Buffer.from(ninetyFiveByteInvalidArg)),
          ]);
          const check5f = yield* watchAntigravityPromptOutcome(profileDirectory, sessionId);
          append([
            [48, USER_INPUT, STATUS_DONE, Buffer.from("proto 0x5f")],
            [49, PLANNER_RESPONSE, STATUS_STEP_ERROR, streamedPlannerErrorPayload],
            [50, ERROR_MESSAGE, STATUS_DONE, protobufLen5fInvalidArg],
          ]);
          const proto5fFailure = failureOf(yield* check5f({ stopReason: "end_turn" }));
          assert.strictEqual(proto5fFailure?.failure.code, "INVALID_ARGUMENT");
          assert.strictEqual(proto5fFailure?.failure.retryable, true);
          assert.strictEqual(proto5fFailure?.resumeWith, "continue");

          // 7. Compound non-canonical status names must keep their full name and not strip suffixes
          for (const [idxOffset, rawStatus] of [
            [0, "CUSTOM_INVALID_ARGUMENT"],
            [1, "X_INTERNAL"],
            [2, "_INVALID_ARGUMENT"],
          ] as const) {
            const checkCustom = yield* watchAntigravityPromptOutcome(profileDirectory, sessionId);
            const base = 60 + idxOffset * 2;
            append([
              [base, USER_INPUT, STATUS_DONE, Buffer.from(`custom ${idxOffset}`)],
              [
                base + 1,
                ERROR_MESSAGE,
                STATUS_DONE,
                errorPayload(`${rawStatus} (code 400): Custom error.`),
              ],
            ]);
            const customFailure = failureOf(yield* checkCustom({ stopReason: "end_turn" }));
            assert.strictEqual(customFailure?.failure.code, rawStatus);
            assert.strictEqual(customFailure?.failure.retryable, false);
          }

          // 8. Normal ASCII error strings whose bytes happen to look like protobuf tags/lengths
          // (82-byte INVALID_ARGUMENT, 71-byte RESOURCE_EXHAUSTED) stay intact in both plain
          // text and valid protobuf envelopes.
          const plain82InvalidArg =
            "INVALID_ARGUMENT (code 400): Request contains an invalid argument. Try again soon.";
          assert.strictEqual(plain82InvalidArg.length, 82);
          for (const [offset, payload] of [
            [0, Buffer.from(plain82InvalidArg)],
            [1, protoField(2, Buffer.from(plain82InvalidArg))],
          ] as const) {
            const check82 = yield* watchAntigravityPromptOutcome(profileDirectory, sessionId);
            const base = 70 + offset * 3;
            append([
              [base, USER_INPUT, STATUS_DONE, Buffer.from(`ascii 82 ${offset}`)],
              [base + 1, PLANNER_RESPONSE, STATUS_STEP_ERROR, streamedPlannerErrorPayload],
              [base + 2, ERROR_MESSAGE, STATUS_DONE, payload],
            ]);
            const f82 = failureOf(yield* check82({ stopReason: "end_turn" }));
            assert.strictEqual(f82?.failure.code, "INVALID_ARGUMENT");
            assert.strictEqual(f82?.failure.retryable, true);
            assert.strictEqual(f82?.resumeWith, "continue");
          }

          const plain71Quota =
            "RESOURCE_EXHAUSTED (code 429): Rate limit exceeded. Please retry later.";
          assert.strictEqual(plain71Quota.length, 71);
          for (const [offset, payload] of [
            [0, Buffer.from(plain71Quota)],
            [1, protoField(2, Buffer.from(plain71Quota))],
          ] as const) {
            const check71 = yield* watchAntigravityPromptOutcome(profileDirectory, sessionId);
            const base = 80 + offset * 2;
            append([
              [base, USER_INPUT, STATUS_DONE, Buffer.from(`ascii 71 ${offset}`)],
              [base + 1, ERROR_MESSAGE, STATUS_DONE, payload],
            ]);
            const f71 = failureOf(yield* check71({ stopReason: "end_turn" }));
            assert.strictEqual(f71?.failure.code, "RESOURCE_EXHAUSTED");
            assert.strictEqual(f71?.failure.class, "usage_limit");
            assert.strictEqual(f71?.failure.retryable, true);
          }

          // 9. Empty/NULL error payloads still emit generic provider_error (never undefined/in_progress).
          const appendNullable = (
            rows: ReadonlyArray<readonly [number, number, number, Uint8Array | null]>,
          ) => {
            const database = new NodeSqlite.DatabaseSync(dbPath);
            try {
              const insert = database.prepare("INSERT INTO steps VALUES (?, ?, ?, 0, ?)");
              for (const [idx, type, status, payload] of rows) {
                insert.run(idx, type, status, payload);
              }
            } finally {
              database.close();
            }
          };
          for (const [offset, errType, errStatus, errBlob] of [
            [0, ERROR_MESSAGE, STATUS_DONE, Buffer.alloc(0)],
            [1, ERROR_MESSAGE, STATUS_DONE, null],
            [2, PLANNER_RESPONSE, STATUS_STEP_ERROR, Buffer.alloc(0)],
          ] as const) {
            const base = 90 + offset * 2;
            append([[base, USER_INPUT, STATUS_DONE, Buffer.from(`empty err ${offset}`)]]);
            const checkEmpty = yield* watchAntigravityPromptOutcome(profileDirectory, sessionId);
            const checkEmptyContAnchor = yield* watchAntigravityPromptOutcome(
              profileDirectory,
              sessionId,
            );
            appendNullable([[base + 1, errType, errStatus, errBlob]]);
            const normEmpty = failureOf(yield* checkEmpty({ stopReason: "end_turn" }));
            assert.strictEqual(normEmpty?.failure.class, "provider_error");
            assert.strictEqual(
              normEmpty?.failure.message,
              "Antigravity stopped this turn because of an error.",
            );
            const contCheck = yield* watchAntigravityContinuationOutcome(
              profileDirectory,
              sessionId,
              checkEmptyContAnchor,
            );
            const contEmpty = failureOf(
              yield* contCheck({ stopReason: "end_turn" }, { continuation: true }),
            );
            assert.strictEqual(contEmpty?.failure.class, "provider_error");
            assert.strictEqual(
              contEmpty?.failure.message,
              "Antigravity stopped this turn because of an error.",
            );
          }
        }).pipe(Effect.provide(NodeServices.layer)),
    );
  });
});
