// oxlint-disable effecttsgo/node-builtin-import -- node:sqlite and lstat read the native session log.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import type { OrchestrationV2ProviderFailure } from "@t3tools/contracts";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as EffectAcpSchema from "effect-acp/compat";

import {
  antigravityPlannerStepHasModelOutput,
  antigravityPlannerStepHasToolCalls,
  protoFields,
  readAntigravityDetachedSideEffectRisk,
} from "./AntigravityChildWork.ts";
import {
  antigravityManagedPath,
  antigravityManagedPathStatus,
  antigravityProfileRoot,
} from "./AntigravityProfilePaths.ts";

// CORTEX_STEP_TYPE_USER_INPUT: a prompt boundary.
const USER_INPUT_STEP_TYPE = 14;
// CORTEX_STEP_TYPE_PLANNER_RESPONSE: the model answered within this turn.
const PLANNER_RESPONSE_STEP_TYPE = 15;
// CORTEX_STEP_TYPE_ERROR_MESSAGE in the native trajectory.
const ERROR_STEP_TYPE = 17;
// CORTEX_STEP_TYPE_CHECKPOINT: native auto-compaction checkpoint.
const CHECKPOINT_STEP_TYPE = 23;
// CORTEX_STEP_TYPE_SYSTEM_MESSAGE: background wake or system notice.
const SYSTEM_MESSAGE_STEP_TYPE = 101;
// CORTEX_STEP_TYPE_INVOKE_SUBAGENT & side-effect tool step types in Antigravity trajectory.
const INVOKE_SUBAGENT_STEP_TYPE = 127;
const SIDE_EFFECT_TOOL_STEP_TYPE = 132;
// Rate-limit/backoff windows within 5 minutes are eligible for Tier A/B backoff recovery rather than long Tier C wait.
const SHORT_BACKOFF_MAX_MILLIS = 5 * 60_000;
// CORTEX_STEP_STATUS_* values in Antigravity's native trajectory database.
const PENDING_STEP_STATUS = 1;
const RUNNING_STEP_STATUS = 2;
const DONE_STEP_STATUS = 3;
const CLEARED_STEP_STATUS = 5;
const CANCELED_STEP_STATUS = 6;
const ERROR_STEP_STATUS = 7;
const WAITING_STEP_STATUS = 8;
// Native retry attempts log "API error (attempt N): ..." before backoff; exhausted or fatal
// errors append "Agent execution terminated due to error."
const NATIVE_RETRY_ATTEMPT = /\bAPI error \(attempt \d+\):/i;
// Protobuf field tags (such as `0x32` = '2') can follow strings directly, so avoid `\b` at the end
// and require strictly descending Go duration units so trailing tag/length bytes cannot be absorbed.
const NATIVE_RETRY_BACKOFF =
  /\bretrying in(?:\s+((?=\d)(?:\d+(?:\.\d+)?h)?(?:\d+(?:\.\d+)?m(?!s))?(?:\d+(?:\.\d+)?s)?(?:\d+(?:\.\d+)?ms)?(?:\d+(?:\.\d+)?(?:us|µs|μs))?(?:\d+(?:\.\d+)?ns)?)(?![A-Za-z_]))?/i;
const EXECUTION_TERMINATED_ERROR = /\bAgent execution terminated due to error\b/i;
const HTTP_STATUS_ERROR = /\bHTTP (\d{3})\b[^\n:]*:\s*(\P{Cc}+)/u;
const HIGH_PRIORITY_SYSTEM_MESSAGE = /\bpriority=MESSAGE_PRIORITY_HIGH\b/;
const LOW_PRIORITY_SYSTEM_MESSAGE = /\bpriority=MESSAGE_PRIORITY_LOW\b/;
// The harness error text leads the payload; a Go stack trace follows it.
const MAX_ERROR_PAYLOAD_BYTES = 16_384;
// Match AntigravityChildWork's per-step cap when inspecting a planner response for tool calls.
const MAX_PLANNER_PAYLOAD_BYTES = 1024 * 1024;
// The Go harness's rendering of a Google API error, as the agent's api_errors.py reads it.
// Status is a gRPC code, or an HTTP status line such as "502 Bad Gateway". A message
// stops at the next error, so each start scans its own span and the match stays linear.
const API_ERROR =
  /Error (\d{3}), Message: ((?:(?!, Status: |Error \d{3}, Message: ).)+), Status: ([A-Z_]+|\d{3}[^,\n]*)/s;
// Antigravity 1.5 with a Google account writes "STATUS (code NNN): message".
const STATUS_ERROR = /(?<![A-Z_])([A-Z_]+) \(code (\d{3})\): (\P{Cc}+)/u;
// Permanent INVALID_ARGUMENT errors (schema/context/signature/payload size) must not auto-retry.
const PERMANENT_INVALID_ARGUMENT =
  /(?:invalid_request_error|context[_ ]?length(?:_exceeded)?|token[_ ]?limit|too many tokens|maximum context|exceeds the maximum|payload (?:size|too large)|schema|function_declarations|invalid tool|unsupported|malformed|field required|thought_signature|invalid\s+`?signature`?)/i;
// Newer Antigravity builds attach the HTTP JSON body (pretty-printed or compact) to the error step.
const ERROR_JSON_START = /\{\s*"error"\s*:/g;
const decodeVerificationError = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      error: Schema.Struct({
        code: Schema.Literal(403),
        status: Schema.Literal("PERMISSION_DENIED"),
        details: Schema.Array(Schema.Unknown),
      }),
    }),
  ),
);
const decodeVerificationErrorInfo = Schema.decodeUnknownOption(
  Schema.Struct({
    "@type": Schema.Literal("type.googleapis.com/google.rpc.ErrorInfo"),
    domain: Schema.Literal("cloudcode-pa.googleapis.com"),
    reason: Schema.Literal("VALIDATION_REQUIRED"),
    metadata: Schema.optionalKey(
      Schema.NullOr(Schema.Struct({ validation_url: Schema.optionalKey(Schema.Unknown) })),
    ),
  }),
);
// Details arrive as a Go map (`reason:QUOTA_EXHAUSTED`) or as the HTTP JSON body (`"reason": "QUOTA_EXHAUSTED"`).
const QUOTA_EXHAUSTED = /\breason"?\s*:\s*"?QUOTA_EXHAUSTED\b/;
// Claude rejects a saved thinking block without a valid signature. It sits in the native
// history, so every later prompt to that session fails the same way.
const INVALID_THINKING_SIGNATURE =
  /\bmessages\.\d+\.content\.\d+(?:\.thinking\.signature: Field required|: Invalid `signature` in `thinking` block)/;
const RESET_TIMESTAMP = /\bquotaResetTimeStamp"?\s*:\s*"?([^\s\]",}]+)/;
const RESET_DELAY =
  /\bquotaResetDelay"?\s*:\s*"?((?:\d+(?:\.\d+)?(?:ns|us|µs|μs|ms|h|m|s))+)(?=[\s\]",}])/;
// google.rpc.RetryInfo, which plain rate limits carry instead of a quota reset.
const RETRY_DELAY =
  /\bretryDelay"?\s*:\s*"?((?:\d+(?:\.\d+)?(?:ns|us|µs|μs|ms|h|m|s))+)(?=[\s\]",}])/;
// Antigravity 1.5 may state the reset only in the message: "... Resets in 4m42s.".
const RESETS_IN = /\bResets in ((?:\d+(?:\.\d+)?(?:ns|us|µs|μs|ms|h|m|s))+)(?!\w|\.\d)/;
const GO_DURATION_PART = /(\d+(?:\.\d+)?)(ns|us|µs|μs|ms|h|m|s)/g;
const GO_DURATION_UNIT_MS: Record<string, number> = {
  ns: 1e-6,
  us: 1e-3,
  µs: 1e-3,
  μs: 1e-3,
  ms: 1,
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
};
// Go's HTTP client and Antigravity's stream reader write transport drops without an HTTP status.
// Protobuf field tags (such as `0x32` = '2') can follow strings directly, so avoid `\b` at the end.
const STREAM_IDLE_TIMEOUT = /\brequest failed: stream idle timeout\b/;
const NETWORK_ISSUE_BANNER =
  /There was a network issue connecting to the server, please try again\./;
const TRANSPORT_ERROR_LINE =
  /\b(?:stream reading error|request failed: (?:Post|Get) "https?:\/\/[^"\n]{1,512}"): [^\n]{0,256}(?:unexpected EOF|(?<![A-Za-z0-9_])EOF|connection reset by peer|broken pipe|network is unreachable|no such host|TLS handshake timeout|i\/o timeout|context deadline exceeded|connection refused|use of closed network connection)(?![A-Za-z_])/;
const NATIVE_SESSION_ID = /^[\w-]+$/;

interface StepMetaRow {
  readonly idx: number;
  readonly type: number;
  readonly status: number | null;
  readonly format: number | null;
}

interface InspectedTurnSteps {
  readonly reachedModel: boolean;
  readonly maxRawIndex: number | undefined;
  readonly onlyLowPrioritySystemMessages: boolean;
  readonly lastStep: StepMetaRow | undefined;
  readonly lastPlannerFinal: boolean;
  readonly lastPlannerHasToolCalls: boolean;
  readonly unconfirmedSideEffect: boolean;
  readonly lastSystemMessagePayload: Uint8Array | null;
  readonly tailError:
    | {
        readonly idx: number;
        readonly source: "error_step" | "failed_planner";
        readonly errorText: string;
      }
    | undefined;
  readonly failedPlannerStreamedOutput: boolean;
  readonly trailingCanceledPlanner: boolean;
  readonly trailingInProgress: boolean;
}

export interface AntigravityOutcomeDetails {
  readonly retryAfterMillis?: number;
  readonly sideEffectRisk: "none" | "unconfirmed_or_present";
  readonly trailingCanceledPlanner: boolean;
  readonly resumeWithContinue: boolean;
  readonly unreadable: boolean;
}

const outcomeDetailsMap = new WeakMap<object, AntigravityOutcomeDetails>();

/** Returns rich non-breaking recovery details (backoff remaining time, side-effect risk, cancel state). */
export function getAntigravityOutcomeDetails(
  outcome: AntigravityPromptOutcome,
): AntigravityOutcomeDetails {
  if (outcome === "completed") {
    return {
      sideEffectRisk: "none",
      trailingCanceledPlanner: false,
      resumeWithContinue: false,
      unreadable: false,
    };
  }
  if (outcome === undefined || typeof outcome !== "object") {
    return {
      sideEffectRisk: "none",
      trailingCanceledPlanner: false,
      resumeWithContinue: false,
      unreadable: false,
    };
  }
  const tracked = outcomeDetailsMap.get(outcome);
  if (tracked !== undefined) {
    return tracked;
  }
  return {
    ...("retryAfterMillis" in outcome && outcome.retryAfterMillis !== undefined
      ? { retryAfterMillis: outcome.retryAfterMillis }
      : {}),
    sideEffectRisk:
      "state" in outcome && outcome.state === "indeterminate" && outcome.reason === "unreadable"
        ? "unconfirmed_or_present"
        : "none",
    trailingCanceledPlanner: false,
    resumeWithContinue: "resumeWith" in outcome && outcome.resumeWith === "continue",
    unreadable:
      "state" in outcome && outcome.state === "indeterminate" && outcome.reason === "unreadable",
  };
}

function attachOutcomeDetails<T extends object>(value: T, details: AntigravityOutcomeDetails): T {
  outcomeDetailsMap.set(value, details);
  return value;
}

export interface AntigravityPromptOutcomeFailure {
  readonly failure: OrchestrationV2ProviderFailure;
  readonly threadDisposition: "reusable" | "broken";
  readonly resumeWith?: string;
}

export type AntigravityPromptOutcome =
  | AntigravityPromptOutcomeFailure
  | "completed"
  | {
      readonly state: "in_progress";
      readonly reason: "running" | "retrying" | "pending_reply";
      readonly lastStepIndex?: number;
      readonly retryFailure?: AntigravityPromptOutcomeFailure;
      readonly retryAfterMillis?: number;
    }
  | {
      readonly state: "indeterminate";
      readonly reason: "unreadable" | "missing" | "no_steps";
    }
  | undefined;

class AntigravitySessionLogError extends Schema.TaggedError<AntigravitySessionLogError>()(
  "AntigravitySessionLogError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not read the Antigravity session log.";
  }
}

const sessionLogError = (cause: unknown) => new AntigravitySessionLogError({ cause });

const readSteps = <A>(file: string, read: (database: NodeSqlite.DatabaseSync) => A) =>
  Effect.try({
    try: () => {
      const database = new NodeSqlite.DatabaseSync(file, { readOnly: true });
      try {
        database.exec("PRAGMA busy_timeout = 100");
        const hasSteps =
          database
            .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'steps'")
            .get() !== undefined;
        return hasSteps ? read(database) : undefined;
      } finally {
        database.close();
      }
    },
    catch: sessionLogError,
  });

const lastStepIndex = (database: NodeSqlite.DatabaseSync) => {
  const index = database.prepare("SELECT max(idx) AS idx FROM steps").get()?.idx;
  return typeof index === "number" ? index : -1;
};

const latestCompletedCheckpointIndex = (
  database: NodeSqlite.DatabaseSync,
): number | null | undefined => {
  const columns = new Set(
    database
      .prepare("SELECT name FROM pragma_table_info('steps')")
      .all()
      .flatMap((column) => (typeof column.name === "string" ? [column.name] : [])),
  );
  if (!columns.has("idx") || !columns.has("step_type") || !columns.has("status")) {
    return undefined;
  }
  const index = database
    .prepare("SELECT max(idx) AS idx FROM steps WHERE step_type = ? AND status = ?")
    .get(CHECKPOINT_STEP_TYPE, DONE_STEP_STATUS)?.idx;
  if (index == null) return null;
  return typeof index === "number" && Number.isSafeInteger(index) ? index : undefined;
};

const isInProgressStepStatus = (status: number | null): boolean =>
  status === PENDING_STEP_STATUS ||
  status === RUNNING_STEP_STATUS ||
  status === WAITING_STEP_STATUS;

const utf8FatalDecoder = new TextDecoder("utf-8", { fatal: true });
const utf8LenientDecoder = new TextDecoder();
const NON_TEXT_PROTO_CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u;
const LEADING_NEWLINE_PLAIN_ERROR =
  /^\n(?:Agent execution|Error \d{3}, Message:|HTTP \d{3}\b|(?:FAILED_PRECONDITION|RESOURCE_EXHAUSTED|DEADLINE_EXCEEDED|INVALID_ARGUMENT|PERMISSION_DENIED|UNAUTHENTICATED|ALREADY_EXISTS|UNIMPLEMENTED|OUT_OF_RANGE|UNAVAILABLE|CANCELLED|DATA_LOSS|NOT_FOUND|INTERNAL|ABORTED|UNKNOWN|QUOTA_EXHAUSTED) \(code \d{3}\):)/;

function decodePlainTextLeaf(bytes: Uint8Array): string | undefined {
  let decoded: string;
  try {
    decoded = utf8FatalDecoder.decode(bytes);
  } catch {
    return undefined;
  }
  if (NON_TEXT_PROTO_CONTROL.test(decoded)) {
    return undefined;
  }
  // A leading 0x0a ('\n') can also be protobuf field 1 wire type 2 (`0x0a <len> ...`); unwrap as
  // protobuf unless it already starts with a plain unprefixed error/status line.
  if (bytes[0] === 0x0a && !LEADING_NEWLINE_PLAIN_ERROR.test(decoded)) {
    return undefined;
  }
  return decoded;
}

function collectProtoFieldValue(value: Uint8Array, out: Array<string>): void {
  if (value.length === 0) return;
  const plain = decodePlainTextLeaf(value);
  if (plain !== undefined) {
    if (/[\p{L}\p{N}]/u.test(plain)) {
      out.push(plain);
    }
    return;
  }
  if (collectProtoText(value, out)) return;
  try {
    const decoded = utf8FatalDecoder.decode(value);
    if (/[\p{L}\p{N}]/u.test(decoded)) {
      out.push(decoded);
    }
  } catch {
    // Skip non-UTF-8 binary fields safely.
  }
}

function collectProtoText(bytes: Uint8Array, out: Array<string>): boolean {
  const plain = decodePlainTextLeaf(bytes);
  if (plain !== undefined) {
    if (/[\p{L}\p{N}]/u.test(plain)) {
      out.push(plain);
    }
    return true;
  }
  let fields: ReadonlyArray<readonly [number, Uint8Array]>;
  try {
    fields = protoFields(bytes);
  } catch {
    return false;
  }
  if (fields.length === 0) return false;
  for (const [, value] of fields) {
    collectProtoFieldValue(value, out);
  }
  return true;
}

function collectTruncatedProtoText(bytes: Uint8Array): Array<string> {
  const plain = decodePlainTextLeaf(bytes);
  if (plain !== undefined) {
    return /[\p{L}\p{N}]/u.test(plain) ? [plain] : [];
  }
  const out: Array<string> = [];
  let offset = 0;
  const varint = () => {
    let value = 0;
    for (let shift = 0; shift < 64; shift += 7) {
      const byte = bytes[offset++];
      if (byte === undefined) throw new Error("Truncated varint");
      value += (byte & 0x7f) * 2 ** shift;
      if (byte < 0x80) return value;
    }
    throw new Error("Overlong varint");
  };
  try {
    while (offset < bytes.length) {
      const key = varint();
      const wire = key % 8;
      if (wire === 0) varint();
      else if (wire === 1) offset += 8;
      else if (wire === 5) offset += 4;
      else if (wire === 2) {
        const length = varint();
        if (offset + length <= bytes.length) {
          const value = bytes.subarray(offset, offset + length);
          offset += length;
          collectProtoFieldValue(value, out);
          continue;
        }
        const tail = bytes.subarray(offset);
        const nested = collectTruncatedProtoText(tail);
        if (nested.length > 0) {
          out.push(...nested);
        } else {
          const decodedTail = utf8LenientDecoder.decode(tail);
          if (/[\p{L}\p{N}]/u.test(decodedTail)) out.push(decodedTail);
        }
        return out;
      } else {
        return [];
      }
    }
  } catch {
    return out;
  }
  return out;
}

// Decode protobuf step/error blobs at real wire field boundaries so 1-byte length prefixes (e.g.
// 0x42 'B', 0x4f 'O', 0x5f '_') never stick to gRPC status names, while preserving plain text
// status lines and falling back to lenient UTF-8 for pre-trimmed payloads.
function decodeStepBlobText(bytes: Uint8Array): string {
  const plain = decodePlainTextLeaf(bytes);
  if (plain !== undefined) {
    return plain;
  }
  const strictOut: Array<string> = [];
  if (collectProtoText(bytes, strictOut) && strictOut.length > 0) {
    return strictOut.join("\n");
  }
  if (bytes.length === MAX_ERROR_PAYLOAD_BYTES) {
    const truncatedOut = collectTruncatedProtoText(bytes);
    if (truncatedOut.length > 0) {
      return truncatedOut.join("\n");
    }
  }
  return utf8LenientDecoder.decode(bytes);
}

const readStepBlobColumns = (
  database: NodeSqlite.DatabaseSync,
  idx: number,
  hasErrorDetails: boolean,
): { readonly payload: Uint8Array | null; readonly errorDetails: Uint8Array | null } => {
  const row = database
    .prepare(
      `SELECT substr(step_payload, 1, ?) AS payload,
         ${hasErrorDetails ? "substr(error_details, 1, ?)" : "NULL"} AS errorDetails
       FROM steps WHERE idx = ?`,
    )
    .get(
      ...(hasErrorDetails
        ? [MAX_ERROR_PAYLOAD_BYTES, MAX_ERROR_PAYLOAD_BYTES, idx]
        : [MAX_ERROR_PAYLOAD_BYTES, idx]),
    );
  return {
    payload: row?.payload instanceof Uint8Array ? row.payload : null,
    errorDetails: row?.errorDetails instanceof Uint8Array ? row.errorDetails : null,
  };
};

const readStepErrorText = (
  database: NodeSqlite.DatabaseSync,
  idx: number,
  hasErrorDetails: boolean,
): string => {
  const { payload, errorDetails } = readStepBlobColumns(database, idx, hasErrorDetails);
  const parts: Array<string> = [];
  if (payload !== null && payload.length > 0) {
    parts.push(decodeStepBlobText(payload));
  }
  if (errorDetails !== null && errorDetails.length > 0) {
    parts.push(decodeStepBlobText(errorDetails));
  }
  // Preserve `""` for confirmed empty/NULL error steps so classifyErrorText still emits
  // generic provider_error instead of treating the error step as absent.
  return parts.join("\n");
};

const readStepPayloadPrefix = (
  database: NodeSqlite.DatabaseSync,
  idx: number,
  hasErrorDetails: boolean,
): Uint8Array | null => {
  const { payload, errorDetails } = readStepBlobColumns(database, idx, hasErrorDetails);
  if (payload !== null && errorDetails !== null && errorDetails.length > 0) {
    const merged = new Uint8Array(payload.length + 1 + errorDetails.length);
    merged.set(payload, 0);
    merged[payload.length] = 0x0a;
    merged.set(errorDetails, payload.length + 1);
    return merged;
  }
  return payload ?? errorDetails;
};

// Inspects the entire step window added after `index` (not only LIMIT 1) so intermediate errors
// followed by a CANCELED or RUNNING retry planner step are never missed, while errors superseded
// by a later final DONE planner response still count as recovered.
const inspectStepsAfter =
  (index: number, turnStartIndex: number) =>
  (database: NodeSqlite.DatabaseSync): InspectedTurnSteps => {
    const columns = new Set(
      database
        .prepare("SELECT name FROM pragma_table_info('steps')")
        .all()
        .flatMap((column) => (typeof column.name === "string" ? [column.name] : [])),
    );
    const hasStatus = columns.has("status");
    const hasFormat = columns.has("step_format");
    const hasErrorDetails = columns.has("error_details");
    const rawRows = database
      .prepare(
        `SELECT idx, step_type AS type, ${hasStatus ? "status" : "NULL"} AS status,
           ${hasFormat ? "step_format" : "NULL"} AS format
         FROM steps WHERE idx > ? ORDER BY idx ASC`,
      )
      .all(index);
    const rows: Array<StepMetaRow> = [];
    let maxRawIndex: number | undefined;
    for (const row of rawRows) {
      if (typeof row?.idx !== "number" || typeof row?.type !== "number") continue;
      maxRawIndex = row.idx;
      const status = typeof row.status === "number" ? row.status : null;
      // Ignore CLEARED (5) steps left behind by compaction when deriving tail state and errors.
      if (status === CLEARED_STEP_STATUS) continue;
      rows.push({
        idx: row.idx,
        type: row.type,
        status,
        format: typeof row.format === "number" ? row.format : null,
      });
    }
    const reachedModel = hasStatus
      ? database
          .prepare("SELECT 1 FROM steps WHERE idx > ? AND step_type = ? AND status = ? LIMIT 1")
          .get(turnStartIndex, PLANNER_RESPONSE_STEP_TYPE, DONE_STEP_STATUS) !== undefined
      : database
          .prepare("SELECT 1 FROM steps WHERE idx > ? AND step_type = ? LIMIT 1")
          .get(turnStartIndex, PLANNER_RESPONSE_STEP_TYPE) !== undefined;
    const lastRawStep = rows.at(-1);
    if (lastRawStep === undefined) {
      return {
        reachedModel,
        maxRawIndex,
        onlyLowPrioritySystemMessages: false,
        lastStep: undefined,
        lastPlannerFinal: false,
        lastPlannerHasToolCalls: false,
        unconfirmedSideEffect: false,
        lastSystemMessagePayload: null,
        tailError: undefined,
        failedPlannerStreamedOutput: false,
        trailingCanceledPlanner: false,
        trailingInProgress: false,
      };
    }

    // Low-priority SYSTEM_MESSAGE notices are neutral with respect to execution state: strip any
    // trailing low-priority notices so they never mask an earlier RUNNING planner, high-priority
    // wake, or unresolved error. Only when the entire window consists solely of low-priority
    // notices may it settle as a silent low-priority notification.
    const isLowPrioritySystemStep = (row: StepMetaRow): boolean => {
      if (row.type !== SYSTEM_MESSAGE_STEP_TYPE) return false;
      const payload = readStepPayloadPrefix(database, row.idx, hasErrorDetails);
      const text = new TextDecoder().decode(payload ?? new Uint8Array());
      return LOW_PRIORITY_SYSTEM_MESSAGE.test(text) && !HIGH_PRIORITY_SYSTEM_MESSAGE.test(text);
    };
    let effectiveLength = rows.length;
    while (effectiveLength > 0 && isLowPrioritySystemStep(rows[effectiveLength - 1]!)) {
      effectiveLength -= 1;
    }
    if (effectiveLength === 0) {
      return {
        reachedModel,
        maxRawIndex,
        onlyLowPrioritySystemMessages: true,
        lastStep: lastRawStep,
        lastPlannerFinal: false,
        lastPlannerHasToolCalls: false,
        unconfirmedSideEffect: false,
        lastSystemMessagePayload: null,
        tailError: undefined,
        failedPlannerStreamedOutput: false,
        trailingCanceledPlanner: false,
        trailingInProgress: false,
      };
    }
    const effectiveRows = rows.slice(0, effectiveLength);
    const lastStep = effectiveRows.at(-1)!;

    const inspectPlannerCompletion = (
      row: StepMetaRow,
    ): {
      readonly final: boolean;
      readonly hasToolCalls: boolean;
      readonly unconfirmed: boolean;
    } => {
      const done =
        row.type === PLANNER_RESPONSE_STEP_TYPE &&
        (row.status === DONE_STEP_STATUS || (!hasStatus && row.status === null));
      if (!done) return { final: false, hasToolCalls: false, unconfirmed: false };
      if (!hasFormat) return { final: true, hasToolCalls: false, unconfirmed: false };
      if (row.format !== 0) return { final: false, hasToolCalls: false, unconfirmed: true };
      const full = database
        .prepare(
          "SELECT step_payload AS payload FROM steps WHERE idx = ? AND length(step_payload) <= ?",
        )
        .get(row.idx, MAX_PLANNER_PAYLOAD_BYTES);
      if (!(full?.payload instanceof Uint8Array)) {
        return { final: false, hasToolCalls: false, unconfirmed: true };
      }
      const hasToolCalls = antigravityPlannerStepHasToolCalls(full.payload);
      if (hasToolCalls === undefined) {
        return { final: false, hasToolCalls: false, unconfirmed: true };
      }
      return {
        final: hasToolCalls === false,
        hasToolCalls: hasToolCalls === true,
        unconfirmed: false,
      };
    };

    const lastPlanner = inspectPlannerCompletion(lastStep);
    const trailingInProgress = isInProgressStepStatus(lastStep.status);
    const trailingCanceledPlanner =
      lastStep.type === PLANNER_RESPONSE_STEP_TYPE && lastStep.status === CANCELED_STEP_STATUS;
    const lastSystemMessagePayload =
      lastStep.type === SYSTEM_MESSAGE_STEP_TYPE
        ? readStepPayloadPrefix(database, lastStep.idx, hasErrorDetails)
        : null;

    let lastPlannerIdxInEffective = -1;
    for (let i = 0; i < effectiveLength; i += 1) {
      if (effectiveRows[i]!.type === PLANNER_RESPONSE_STEP_TYPE) {
        lastPlannerIdxInEffective = i;
      }
    }
    let unconfirmedSideEffect = lastPlanner.hasToolCalls || lastPlanner.unconfirmed;
    for (let i = 0; i < effectiveLength; i += 1) {
      const row = effectiveRows[i]!;
      if (row.type === PLANNER_RESPONSE_STEP_TYPE && row.status === DONE_STEP_STATUS) {
        if (inspectPlannerCompletion(row).unconfirmed) {
          unconfirmedSideEffect = true;
          break;
        }
      }
      if (row.type === SIDE_EFFECT_TOOL_STEP_TYPE || row.type === INVOKE_SUBAGENT_STEP_TYPE) {
        const settledDoneOrCanceled =
          row.status === DONE_STEP_STATUS || row.status === CANCELED_STEP_STATUS;
        if (!settledDoneOrCanceled || i > lastPlannerIdxInEffective) {
          unconfirmedSideEffect = true;
          break;
        }
      }
    }
    const plannerStepStreamedOutput = (row: StepMetaRow): boolean => {
      if (row.type !== PLANNER_RESPONSE_STEP_TYPE || row.status !== ERROR_STEP_STATUS) {
        return false;
      }
      if (hasFormat && row.format !== 0) {
        return false;
      }
      const full = database
        .prepare(
          "SELECT step_payload AS payload FROM steps WHERE idx = ? AND length(step_payload) <= ?",
        )
        .get(row.idx, MAX_PLANNER_PAYLOAD_BYTES);
      if (!(full?.payload instanceof Uint8Array)) {
        return false;
      }
      return antigravityPlannerStepHasModelOutput(full.payload) === true;
    };

    let tailError: InspectedTurnSteps["tailError"];
    let failedPlannerStreamedOutput = false;
    // Walk backwards from the latest effective step until a successful completed planner response
    // or a user prompt boundary (including a trailing USER_INPUT starting a new request), picking
    // the chronologically newest unsuperseded error step and only associating an immediately
    // preceding failed planner step from that same attempt (never across intervening errors,
    // canceled planners, or tool steps).
    for (let i = effectiveRows.length - 1; i >= 0; i -= 1) {
      const row = effectiveRows[i]!;
      if (
        row.type === PLANNER_RESPONSE_STEP_TYPE &&
        (row.status === DONE_STEP_STATUS || (!hasStatus && row.status === null))
      ) {
        break;
      }
      if (row.type === USER_INPUT_STEP_TYPE) {
        break;
      }
      if (row.type === ERROR_STEP_TYPE) {
        if (tailError !== undefined) {
          break;
        }
        tailError = {
          idx: row.idx,
          source: "error_step",
          errorText: readStepErrorText(database, row.idx, hasErrorDetails),
        };
        continue;
      }
      if (row.type === PLANNER_RESPONSE_STEP_TYPE && row.status === ERROR_STEP_STATUS) {
        if (tailError === undefined) {
          tailError = {
            idx: row.idx,
            source: "failed_planner",
            errorText: readStepErrorText(database, row.idx, hasErrorDetails),
          };
        }
        failedPlannerStreamedOutput = plannerStepStreamedOutput(row);
        break;
      }
      if (tailError !== undefined) {
        break;
      }
    }

    return {
      reachedModel,
      maxRawIndex,
      onlyLowPrioritySystemMessages: false,
      lastStep,
      lastPlannerFinal: lastPlanner.final,
      lastPlannerHasToolCalls: lastPlanner.hasToolCalls,
      unconfirmedSideEffect,
      lastSystemMessagePayload,
      tailError,
      failedPlannerStreamedOutput,
      trailingCanceledPlanner,
      trailingInProgress,
    };
  };

function parseGoDurationMillis(delay: string): number | undefined {
  let delayMs = 0;
  for (const [, amount, unit] of delay.matchAll(GO_DURATION_PART)) {
    delayMs += Number(amount) * (GO_DURATION_UNIT_MS[unit!] ?? 0);
  }
  return delayMs > 0 ? Math.ceil(delayMs) : undefined;
}

function parseRetryAfterMillis(text: string, now?: DateTime.Utc): number | undefined {
  const backoff = NATIVE_RETRY_BACKOFF.exec(text)?.[1];
  const retryDelay = RETRY_DELAY.exec(text)?.[1];
  const resetDelay = RESET_DELAY.exec(text)?.[1];
  const resetsIn = RESETS_IN.exec(text)?.[1];
  const parsedDelay =
    (retryDelay ? parseGoDurationMillis(retryDelay) : undefined) ??
    (backoff ? parseGoDurationMillis(backoff) : undefined) ??
    (resetDelay ? parseGoDurationMillis(resetDelay) : undefined) ??
    (resetsIn ? parseGoDurationMillis(resetsIn) : undefined);
  if (parsedDelay !== undefined) return parsedDelay;
  const timestamp = RESET_TIMESTAMP.exec(text)?.[1];
  if (timestamp !== undefined && now !== undefined) {
    const parsedReset = Option.getOrUndefined(DateTime.make(timestamp));
    if (parsedReset !== undefined) {
      return Math.max(0, DateTime.toEpochMillis(parsedReset) - DateTime.toEpochMillis(now));
    }
  }
  return undefined;
}

function resetAtFrom(text: string, now: DateTime.Utc | undefined): string | undefined {
  // makeProviderFailure drops a timestamp that does not parse, so fall back to the delay.
  const timestamp = RESET_TIMESTAMP.exec(text)?.[1];
  if (timestamp !== undefined && Option.isSome(DateTime.make(timestamp))) return timestamp;
  const delay =
    RESET_DELAY.exec(text)?.[1] ?? RETRY_DELAY.exec(text)?.[1] ?? RESETS_IN.exec(text)?.[1];
  if (delay === undefined || now === undefined) return undefined;
  const delayMs = parseGoDurationMillis(delay);
  return delayMs !== undefined
    ? DateTime.formatIso(DateTime.add(now, { milliseconds: delayMs }))
    : undefined;
}

// Reorders STATUS_ERROR's groups to API_ERROR's: HTTP status, message, status name.
function statusError(text: string) {
  const match = STATUS_ERROR.exec(text);
  return match === null ? null : ([match[0], match[2], match[3], match[1]] as const);
}

function balancedJsonObject(text: string, start: number): string | undefined {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return undefined;
}

function verificationErrorInfo(text: string) {
  for (const match of text.matchAll(ERROR_JSON_START)) {
    const json = balancedJsonObject(text, match.index);
    if (json === undefined) continue;
    const response = Option.getOrUndefined(decodeVerificationError(json));
    if (response === undefined) continue;
    for (const detail of response.error.details) {
      const info = Option.getOrUndefined(decodeVerificationErrorInfo(detail));
      if (info !== undefined) return info;
    }
  }
  return undefined;
}

function httpStatusError(text: string) {
  const match = HTTP_STATUS_ERROR.exec(text);
  return match === null ? null : ([match[0], match[1], match[2], `HTTP_${match[1]}`] as const);
}

function classifyErrorText(
  stopReason: EffectAcpSchema.StopReason,
  errorText: string | undefined,
  reachedModel: boolean,
  now: DateTime.Utc | undefined,
  failedPlannerStreamedOutput = false,
): AntigravityPromptOutcomeFailure | undefined {
  // The agent maps only the SDK's QUOTA_EXHAUSTED stop reason to `refusal`.
  if (errorText === undefined && stopReason !== "refusal") return undefined;
  const text = errorText ?? "";
  const apiError = API_ERROR.exec(text) ?? statusError(text) ?? httpStatusError(text);
  const reusable = (failure: OrchestrationV2ProviderFailure) =>
    ({ failure, threadDisposition: "reusable" }) as const;
  const withMeta = (
    outcomeFailure: AntigravityPromptOutcomeFailure,
    opts?: { readonly resumeWithContinue?: boolean; readonly retryAfterMillis?: number },
  ): AntigravityPromptOutcomeFailure =>
    attachOutcomeDetails(outcomeFailure, {
      ...(opts?.retryAfterMillis === undefined ? {} : { retryAfterMillis: opts.retryAfterMillis }),
      sideEffectRisk: "none",
      trailingCanceledPlanner: false,
      resumeWithContinue:
        opts?.resumeWithContinue === true || outcomeFailure.resumeWith === "continue",
      unreadable: false,
    });
  if (stopReason === "refusal" || QUOTA_EXHAUSTED.test(text)) {
    const retryAfter = parseRetryAfterMillis(text, now);
    return withMeta(
      reusable(
        makeProviderFailure({
          class: "usage_limit",
          message: "You have reached your Antigravity quota for this period.",
          code: apiError?.[3] ?? "QUOTA_EXHAUSTED",
          retryable: true,
          resetAt: resetAtFrom(text, now) ?? null,
        }),
      ),
      { ...(retryAfter === undefined ? {} : { retryAfterMillis: retryAfter }) },
    );
  }
  if (INVALID_THINKING_SIGNATURE.test(text)) {
    return withMeta({
      failure: makeProviderFailure({
        class: "provider_error",
        message:
          "Antigravity's saved conversation can no longer be sent to the model. The next message starts a fresh Antigravity session with this thread's context.",
        code: "INVALID_THINKING_SIGNATURE",
        retryable: true,
      }),
      threadDisposition: "broken",
    });
  }
  const verification = verificationErrorInfo(text);
  if (verification !== undefined) {
    return withMeta(
      reusable(
        makeProviderFailure({
          class: "permission_error",
          message: "Verify your Google account, then retry this turn.",
          code: "VALIDATION_REQUIRED",
          retryable: false,
          verificationUrl: verification.metadata?.validation_url,
        }),
      ),
    );
  }
  if (apiError === null) {
    const streamIdleTimeout = STREAM_IDLE_TIMEOUT.test(text);
    if (streamIdleTimeout || NETWORK_ISSUE_BANNER.test(text) || TRANSPORT_ERROR_LINE.test(text)) {
      const failure = makeProviderFailure({
        class: "transport_error",
        message: streamIdleTimeout
          ? "Antigravity timed out waiting for a response from the server. Retry this turn."
          : "There was a network issue connecting to Antigravity. Retry this turn.",
        code: streamIdleTimeout ? "STREAM_IDLE_TIMEOUT" : "NETWORK_ERROR",
        retryable: true,
      });
      const retryAfter = parseRetryAfterMillis(text, now);
      return withMeta(
        reachedModel
          ? { failure, threadDisposition: "reusable", resumeWith: "continue" }
          : reusable(failure),
        { ...(retryAfter === undefined ? {} : { retryAfterMillis: retryAfter }) },
      );
    }
    return withMeta(
      reusable(
        makeProviderFailure({
          class: "provider_error",
          message: "Antigravity stopped this turn because of an error.",
        }),
      ),
    );
  }
  const [, httpStatus, message, status] = apiError;
  const rateLimited = httpStatus === "429" || status === "RESOURCE_EXHAUSTED";
  // A 404 before the model answered is an unknown or unentitled model; after, a transient edge error.
  const transientNotFound = httpStatus === "404" && reachedModel;
  // A mid-stream HTTP 400 INVALID_ARGUMENT after the failing planner step already streamed output
  // is a transient upstream stream abort, unlike pre-flight 400/schema/context-length rejections.
  const transientInvalidArgument =
    httpStatus === "400" &&
    status === "INVALID_ARGUMENT" &&
    failedPlannerStreamedOutput &&
    !PERMANENT_INVALID_ARGUMENT.test(text);
  const transientServerError =
    httpStatus === "500" ||
    httpStatus === "502" ||
    httpStatus === "503" ||
    httpStatus === "504" ||
    httpStatus === "529" ||
    (httpStatus !== undefined && Number(httpStatus) >= 500) ||
    status === "UNAVAILABLE" ||
    status === "INTERNAL" ||
    status === "DEADLINE_EXCEEDED";
  const serverRemainingMillis = parseRetryAfterMillis(text, now);
  const shortRateLimit =
    rateLimited &&
    serverRemainingMillis !== undefined &&
    serverRemainingMillis <= SHORT_BACKOFF_MAX_MILLIS;
  const failure = makeProviderFailure({
    class: rateLimited ? "usage_limit" : "provider_error",
    message: message!.trim(),
    code: status ?? null,
    retryable: rateLimited || transientNotFound || transientInvalidArgument || transientServerError,
    resetAt: resetAtFrom(text, now) ?? null,
  });
  const baseFailure: AntigravityPromptOutcomeFailure =
    transientNotFound || transientInvalidArgument || transientServerError
      ? { failure, threadDisposition: "reusable", resumeWith: "continue" }
      : reusable(failure);
  return withMeta(baseFailure, {
    ...(serverRemainingMillis === undefined ? {} : { retryAfterMillis: serverRemainingMillis }),
    resumeWithContinue:
      transientNotFound || transientInvalidArgument || transientServerError || shortRateLimit,
  });
}

const conversationSegments = ["antigravity-acp", "conversations"];

/**
 * Reads the latest completed native compaction checkpoint (`CORTEX_STEP_TYPE_CHECKPOINT`,
 * `DONE`) from this session's own unlinked database, scoped by DB file identity (`dev`/`ino`).
 * Returns a version token when a completed checkpoint exists, `null` when the managed path is
 * valid and has no completed checkpoint yet, or `undefined` when unreadable or untrusted.
 */
export const readAntigravityContextVersion = Effect.fn("AntigravityTurnOutcome.contextVersion")(
  function* (profileDirectory: string, sessionId: string) {
    if (!NATIVE_SESSION_ID.test(sessionId)) return undefined;
    const segments = [...conversationSegments, `${sessionId}.db`];
    const resolved = yield* Effect.tryPromise({
      try: async () => {
        const root = await antigravityProfileRoot(profileDirectory);
        if (root === undefined) return { _tag: "untrusted" } as const;
        const status = await antigravityManagedPathStatus(root, segments, "file");
        return status._tag === "present"
          ? ({
              _tag: "file",
              root,
              path: status.path,
              dev: status.info.dev,
              ino: status.info.ino,
            } as const)
          : status;
      },
      catch: sessionLogError,
    }).pipe(Effect.orElseSucceed(() => ({ _tag: "untrusted" }) as const));
    if (resolved._tag === "untrusted") return undefined;
    if (resolved._tag === "missing") return null;
    const checkpointIndex = yield* readSteps(resolved.path, latestCompletedCheckpointIndex).pipe(
      Effect.orElseSucceed(() => undefined),
    );
    if (checkpointIndex === undefined) return undefined;
    const after = yield* Effect.tryPromise({
      try: () => antigravityManagedPath(resolved.root, segments, "file"),
      catch: sessionLogError,
    }).pipe(Effect.orElseSucceed(() => undefined));
    if (after === undefined || after.info.dev !== resolved.dev || after.info.ino !== resolved.ino) {
      return undefined;
    }
    return checkpointIndex === null ? null : `${resolved.dev}:${resolved.ino}:${checkpointIndex}`;
  },
);

type PromptOutcomeCheck = (
  result: EffectAcpSchema.PromptResponse,
  options?: { readonly retired?: boolean; readonly continuation?: boolean },
) => Effect.Effect<AntigravityPromptOutcome>;

interface PromptBaseline {
  readonly root: string;
  readonly sessionId: string;
  identity: { readonly dev: number; readonly ino: number } | undefined;
  conversationsDirObserved: boolean;
  readonly startIndex: number;
  consumedStepIndex: number | undefined;
  readonly errorAnchors: Map<string, DateTime.Utc>;
}

// Where each check's prompt started (and its last consumed step), so prompt-steers and
// post-settle continuations delimit their native step windows accurately.
const promptBaselines = new WeakMap<PromptOutcomeCheck, PromptBaseline>();

function evaluateInspectedSteps(
  result: EffectAcpSchema.PromptResponse,
  inspected: InspectedTurnSteps,
  now: DateTime.Utc | undefined,
  options?: { readonly retired?: boolean; readonly continuation?: boolean },
): {
  readonly outcome: AntigravityPromptOutcome;
  readonly consumedStepIndex?: number;
} {
  const decorateOutcome = <T extends AntigravityPromptOutcome>(outcome: T): T => {
    if (outcome !== null && typeof outcome === "object" && inspected.unconfirmedSideEffect) {
      const existing = getAntigravityOutcomeDetails(outcome);
      attachOutcomeDetails(outcome, {
        ...existing,
        sideEffectRisk: "unconfirmed_or_present",
      });
    }
    return outcome;
  };
  const withoutOpenPrompt = options?.retired === true || options?.continuation === true;
  const lastStep = inspected.lastStep;
  if (lastStep === undefined) {
    const typed = classifyErrorText(result.stopReason, undefined, inspected.reachedModel, now);
    if (typed !== undefined) return { outcome: decorateOutcome(typed) };
    return {
      outcome: withoutOpenPrompt
        ? decorateOutcome({ state: "indeterminate", reason: "no_steps" } as const)
        : undefined,
    };
  }

  const consumedIndex = inspected.maxRawIndex ?? lastStep.idx;

  // 0. Window contains solely low-priority SYSTEM_MESSAGE notices (no pending planner/wake/error).
  if (inspected.onlyLowPrioritySystemMessages) {
    const typed = classifyErrorText(result.stopReason, undefined, inspected.reachedModel, now);
    if (typed !== undefined)
      return { outcome: decorateOutcome(typed), consumedStepIndex: consumedIndex };
    return { outcome: undefined, consumedStepIndex: consumedIndex };
  }

  // 1. A final completed PLANNER_RESPONSE without tool calls supersedes any earlier transient error.
  if (inspected.lastPlannerFinal) {
    const typed = classifyErrorText(result.stopReason, undefined, inspected.reachedModel, now);
    if (typed !== undefined)
      return { outcome: decorateOutcome(typed), consumedStepIndex: consumedIndex };
    return {
      outcome: withoutOpenPrompt ? ("completed" as const) : undefined,
      consumedStepIndex: consumedIndex,
    };
  }

  // Classify the chronologically newest unsuperseded error in the tail segment.
  const errorSource = inspected.tailError;
  const errorText = errorSource?.errorText;
  const classifiedFailure = classifyErrorText(
    result.stopReason,
    errorText,
    inspected.reachedModel,
    now,
    inspected.failedPlannerStreamedOutput,
  );
  const retryAfterMillis =
    errorText === undefined ? undefined : parseRetryAfterMillis(errorText, now);

  // 2. An actively running/pending/waiting step means native execution (or native retry) is in flight.
  if (inspected.trailingInProgress) {
    if (
      lastStep.type === PLANNER_RESPONSE_STEP_TYPE ||
      lastStep.type === CHECKPOINT_STEP_TYPE ||
      lastStep.type === USER_INPUT_STEP_TYPE ||
      lastStep.type === SYSTEM_MESSAGE_STEP_TYPE ||
      withoutOpenPrompt
    ) {
      return {
        outcome: decorateOutcome({
          state: "in_progress",
          reason: classifiedFailure !== undefined ? "retrying" : "running",
          lastStepIndex: lastStep.idx,
          ...(classifiedFailure !== undefined && errorSource !== undefined
            ? { errorStepIndex: errorSource.idx }
            : {}),
          ...(classifiedFailure === undefined ? {} : { retryFailure: classifiedFailure }),
          ...(retryAfterMillis === undefined ? {} : { retryAfterMillis }),
        }),
      };
    }
  }

  // 3. A DONE planner response with tool calls still awaits tool execution.
  if (inspected.lastPlannerHasToolCalls && withoutOpenPrompt) {
    return {
      outcome: decorateOutcome({
        state: "in_progress",
        reason: "running",
        lastStepIndex: lastStep.idx,
      }),
    };
  }

  // 4. An unsuperseded error in the tail segment.
  if (classifiedFailure !== undefined) {
    const terminated = errorText !== undefined && EXECUTION_TERMINATED_ERROR.test(errorText);
    const quota =
      result.stopReason === "refusal" ||
      (errorText !== undefined && QUOTA_EXHAUSTED.test(errorText));
    // Explicit native backoff (`retrying in ...`) is independent execution-state evidence even when
    // the error text format is unknown (`retryable: null`). Implicit backoff (failed planner before
    // terminal error step, or continuation `API error (attempt N)` without an open RPC exit) still
    // requires a retryable error classification.
    const explicitNativeBackoff = errorText !== undefined && NATIVE_RETRY_BACKOFF.test(errorText);
    const retryableNativeBackoff =
      !inspected.trailingCanceledPlanner &&
      !terminated &&
      !quota &&
      (explicitNativeBackoff ||
        (classifiedFailure.failure.retryable === true &&
          ((withoutOpenPrompt && errorText !== undefined && NATIVE_RETRY_ATTEMPT.test(errorText)) ||
            errorSource?.source === "failed_planner")));
    if (retryableNativeBackoff) {
      return {
        outcome: decorateOutcome({
          state: "in_progress",
          reason: "retrying",
          lastStepIndex: lastStep.idx,
          ...(errorSource === undefined ? {} : { errorStepIndex: errorSource.idx }),
          retryFailure: classifiedFailure,
          ...(retryAfterMillis === undefined ? {} : { retryAfterMillis }),
        }),
      };
    }
    return {
      outcome: decorateOutcome(classifiedFailure),
      consumedStepIndex: consumedIndex,
    };
  }

  // 5. A CANCELED planner step with no error step and no user interrupt did not complete cleanly.
  if (inspected.trailingCanceledPlanner) {
    const canceledFailure: AntigravityPromptOutcomeFailure = {
      failure: makeProviderFailure({
        class: "provider_error",
        code: "NATIVE_TURN_CANCELED",
        message: "Antigravity cancelled this turn before completing a response.",
        retryable: true,
      }),
      threadDisposition: "reusable",
    };
    attachOutcomeDetails(canceledFailure, {
      sideEffectRisk: inspected.unconfirmedSideEffect ? "unconfirmed_or_present" : "none",
      trailingCanceledPlanner: true,
      resumeWithContinue: !inspected.unconfirmedSideEffect,
      unreadable: false,
    });
    return {
      outcome: canceledFailure,
      consumedStepIndex: consumedIndex,
    };
  }

  // 6. Pending wake / input / checkpoint / tool result with no final planner response yet.
  if (withoutOpenPrompt) {
    if (lastStep.type === SYSTEM_MESSAGE_STEP_TYPE) {
      const systemText = new TextDecoder().decode(
        inspected.lastSystemMessagePayload ?? new Uint8Array(),
      );
      const lowPriorityOnly =
        LOW_PRIORITY_SYSTEM_MESSAGE.test(systemText) &&
        !HIGH_PRIORITY_SYSTEM_MESSAGE.test(systemText);
      if (!lowPriorityOnly) {
        return {
          outcome: decorateOutcome({
            state: "in_progress",
            reason: "pending_reply",
            lastStepIndex: lastStep.idx,
          }),
        };
      }
      return { outcome: undefined, consumedStepIndex: consumedIndex };
    }
    if (lastStep.type === USER_INPUT_STEP_TYPE || lastStep.type === CHECKPOINT_STEP_TYPE) {
      return {
        outcome: decorateOutcome({
          state: "in_progress",
          reason: "pending_reply",
          lastStepIndex: lastStep.idx,
        }),
      };
    }
    return {
      outcome: decorateOutcome({
        state: "in_progress",
        reason: "running",
        lastStepIndex: lastStep.idx,
      }),
    };
  }

  return { outcome: undefined, consumedStepIndex: consumedIndex };
}

function makeUnreadableOutcomeCheck(): PromptOutcomeCheck {
  return Effect.fn("AntigravityTurnOutcome.checkUnreadable")(function* (
    result: EffectAcpSchema.PromptResponse,
    options?: { readonly retired?: boolean; readonly continuation?: boolean },
  ) {
    const now = options?.retired === true ? undefined : yield* DateTime.now;
    const typed = classifyErrorText(result.stopReason, undefined, false, now);
    if (typed !== undefined) return typed;
    return { state: "indeterminate", reason: "unreadable" } as const;
  });
}

function makeBoundOutcomeCheck(input: {
  readonly root: string;
  readonly sessionId: string;
  readonly segments: ReadonlyArray<string>;
  readonly identity: { readonly dev: number; readonly ino: number } | undefined;
  readonly conversationsDirObserved: boolean;
  readonly startIndex: number;
  readonly turnStartIndex: number;
  readonly errorAnchors?: Map<string, DateTime.Utc> | undefined;
}): PromptOutcomeCheck {
  const baseline: PromptBaseline = {
    root: input.root,
    sessionId: input.sessionId,
    identity: input.identity,
    conversationsDirObserved: input.conversationsDirObserved,
    startIndex: input.startIndex,
    consumedStepIndex: input.startIndex >= 0 ? input.startIndex : undefined,
    errorAnchors: input.errorAnchors ?? new Map(),
  };
  const check: PromptOutcomeCheck = Effect.fn("AntigravityTurnOutcome.check")(function* (
    result: EffectAcpSchema.PromptResponse,
    options?: { readonly retired?: boolean; readonly continuation?: boolean },
  ) {
    const retired = options?.retired === true;
    const withoutOpenPrompt = retired || options?.continuation === true;
    const now = retired ? undefined : yield* DateTime.now;
    if (!baseline.conversationsDirObserved) {
      const dirStatus = yield* Effect.tryPromise({
        try: () => antigravityManagedPathStatus(baseline.root, conversationSegments, "directory"),
        catch: sessionLogError,
      }).pipe(Effect.orElseSucceed(() => ({ _tag: "untrusted" }) as const));
      if (dirStatus._tag === "untrusted") {
        const typed = classifyErrorText(result.stopReason, undefined, false, now);
        return typed ?? ({ state: "indeterminate", reason: "unreadable" } as const);
      }
      if (dirStatus._tag === "missing") {
        const typed = classifyErrorText(result.stopReason, undefined, false, now);
        if (typed !== undefined) return typed;
        if (baseline.identity !== undefined) {
          return { state: "indeterminate", reason: "unreadable" } as const;
        }
        return withoutOpenPrompt
          ? ({ state: "indeterminate", reason: "missing" } as const)
          : undefined;
      }
      baseline.conversationsDirObserved = true;
    }
    const afterStatus = yield* Effect.tryPromise({
      try: () => antigravityManagedPathStatus(baseline.root, input.segments, "file"),
      catch: sessionLogError,
    }).pipe(Effect.orElseSucceed(() => ({ _tag: "untrusted" }) as const));
    if (afterStatus._tag === "untrusted") {
      const typed = classifyErrorText(result.stopReason, undefined, false, now);
      return typed ?? ({ state: "indeterminate", reason: "unreadable" } as const);
    }
    if (afterStatus._tag === "missing") {
      const typed = classifyErrorText(result.stopReason, undefined, false, now);
      if (typed !== undefined) return typed;
      if (baseline.identity !== undefined) {
        return { state: "indeterminate", reason: "unreadable" } as const;
      }
      return withoutOpenPrompt
        ? ({ state: "indeterminate", reason: "missing" } as const)
        : undefined;
    }
    if (
      baseline.identity !== undefined &&
      (afterStatus.info.dev !== baseline.identity.dev ||
        afterStatus.info.ino !== baseline.identity.ino)
    ) {
      const typed = classifyErrorText(result.stopReason, undefined, false, now);
      return typed ?? ({ state: "indeterminate", reason: "unreadable" } as const);
    }
    baseline.identity ??= { dev: afterStatus.info.dev, ino: afterStatus.info.ino };
    const readResult = yield* readSteps(
      afterStatus.path,
      inspectStepsAfter(baseline.startIndex, input.turnStartIndex),
    ).pipe(
      Effect.map((value) =>
        value === undefined ? ({ _tag: "unreadable" } as const) : ({ _tag: "ok", value } as const),
      ),
      Effect.tapError(() =>
        Effect.logWarning("Could not read the Antigravity session log after the prompt."),
      ),
      Effect.orElseSucceed(() => ({ _tag: "unreadable" }) as const),
    );
    if (readResult._tag === "unreadable") {
      const typed = classifyErrorText(result.stopReason, undefined, false, now);
      return typed ?? ({ state: "indeterminate", reason: "unreadable" } as const);
    }
    const tailErrorIdx = readResult.value.tailError?.idx;
    let anchoredNow = now;
    if (anchoredNow !== undefined && tailErrorIdx !== undefined) {
      const idKey =
        baseline.identity === undefined
          ? "no_db"
          : `${baseline.identity.dev}:${baseline.identity.ino}`;
      const anchorKey = `${idKey}:${tailErrorIdx}`;
      const existingAnchor = baseline.errorAnchors.get(anchorKey);
      if (existingAnchor !== undefined) {
        anchoredNow = existingAnchor;
      } else {
        baseline.errorAnchors.set(anchorKey, anchoredNow);
      }
    }
    const evaluated = evaluateInspectedSteps(result, readResult.value, anchoredNow, options);
    if (evaluated.consumedStepIndex !== undefined) {
      baseline.consumedStepIndex = Math.max(
        baseline.consumedStepIndex ?? -1,
        evaluated.consumedStepIndex,
      );
    }
    return evaluated.outcome;
  });
  promptBaselines.set(check, baseline);
  return check;
}

/**
 * Antigravity reports an upstream API failure as a chat message and `end_turn`, or leaves a
 * post-settle continuation retrying natively in the session log. Reads only steps added after the
 * turn's baseline, read-only, from this session's own unlinked database, classifying the native
 * state into in-progress/retrying, completed, explicit failure, or indeterminate (unreadable).
 */
export const watchAntigravityPromptOutcome = Effect.fn("AntigravityTurnOutcome.watch")(function* (
  profileDirectory: string,
  sessionId: string,
  turnStart?: PromptOutcomeCheck,
  previous?: PromptOutcomeCheck,
) {
  const typedOnly: PromptOutcomeCheck = (result) =>
    DateTime.now.pipe(
      Effect.map((now) => classifyErrorText(result.stopReason, undefined, false, now)),
    );
  if (!NATIVE_SESSION_ID.test(sessionId)) return typedOnly;
  const segments = [...conversationSegments, `${sessionId}.db`];
  const before = yield* Effect.tryPromise({
    try: async () => {
      const root = await antigravityProfileRoot(profileDirectory);
      if (root === undefined) {
        try {
          await NodeFSP.lstat(profileDirectory);
          return { _tag: "untrusted" } as const;
        } catch (error) {
          const code = (error as NodeJS.ErrnoException | undefined)?.code;
          return code === "ENOENT" || code === "ENOTDIR"
            ? ({ _tag: "unavailable" } as const)
            : ({ _tag: "untrusted" } as const);
        }
      }
      const dirStatus = await antigravityManagedPathStatus(root, conversationSegments, "directory");
      if (dirStatus._tag === "untrusted") return { _tag: "untrusted" } as const;
      if (dirStatus._tag === "missing") {
        return {
          _tag: "ready",
          root,
          identity: undefined,
          conversationsDirObserved: false,
          startIndex: -1,
        } as const;
      }
      const status = await antigravityManagedPathStatus(root, segments, "file");
      if (status._tag === "untrusted") return { _tag: "untrusted" } as const;
      if (status._tag === "missing") {
        return {
          _tag: "ready",
          root,
          identity: undefined,
          conversationsDirObserved: true,
          startIndex: -1,
        } as const;
      }
      return {
        _tag: "ready",
        root,
        identity: { dev: status.info.dev, ino: status.info.ino },
        conversationsDirObserved: true,
        startIndex: undefined,
      } as const;
    },
    catch: sessionLogError,
  }).pipe(Effect.orElseSucceed(() => ({ _tag: "untrusted" }) as const));
  if (before._tag === "unavailable") {
    return typedOnly;
  }
  if (before._tag === "untrusted") {
    yield* Effect.logWarning("The Antigravity session log is not this session's own file.");
    return makeUnreadableOutcomeCheck();
  }
  const matchesBaseline = (candidate: PromptBaseline | undefined): candidate is PromptBaseline =>
    candidate !== undefined &&
    candidate.root === before.root &&
    candidate.sessionId === sessionId &&
    (candidate.identity === undefined ||
      (before.identity !== undefined &&
        candidate.identity.dev === before.identity.dev &&
        candidate.identity.ino === before.identity.ino));
  const turnBaseline = turnStart === undefined ? undefined : promptBaselines.get(turnStart);
  const previousBaseline = previous === undefined ? undefined : promptBaselines.get(previous);
  const startIndex =
    before.startIndex ??
    (yield* readSteps(NodePath.join(before.root, ...segments), lastStepIndex).pipe(
      Effect.orElseSucceed(() => undefined),
    ));
  if (startIndex === undefined) {
    // If the DB is temporarily locked at prompt start, reuse a trusted prior cursor on the same
    // file identity so subsequent outcome checks recover once the lock clears. Without a trusted
    // cursor, fail closed as unreadable rather than guessing a step boundary later.
    const fallback = matchesBaseline(turnBaseline)
      ? turnBaseline
      : matchesBaseline(previousBaseline)
        ? previousBaseline
        : undefined;
    if (fallback !== undefined) {
      const anchoredStart = fallback.consumedStepIndex ?? fallback.startIndex;
      return makeBoundOutcomeCheck({
        root: before.root,
        sessionId,
        segments,
        identity: before.identity,
        conversationsDirObserved: true,
        startIndex: anchoredStart,
        turnStartIndex: matchesBaseline(turnBaseline) ? turnBaseline.startIndex : anchoredStart,
        errorAnchors: fallback.errorAnchors,
      });
    }
    yield* Effect.logWarning("Could not read the Antigravity session log before the prompt.");
    return makeUnreadableOutcomeCheck();
  }
  // A turn baseline from an earlier copy of this session's log has no bearing on this one.
  const turnStartIndex =
    matchesBaseline(turnBaseline) && turnBaseline.startIndex <= startIndex
      ? turnBaseline.startIndex
      : startIndex;
  return makeBoundOutcomeCheck({
    root: before.root,
    sessionId,
    segments,
    identity: before.identity,
    conversationsDirObserved: before.conversationsDirObserved,
    startIndex,
    turnStartIndex,
    errorAnchors: matchesBaseline(turnBaseline)
      ? turnBaseline.errorAnchors
      : matchesBaseline(previousBaseline)
        ? previousBaseline.errorAnchors
        : undefined,
  });
});

/**
 * Anchors a post-settle continuation check at the previous turn's last consumed native step
 * (falling back to the current step index only when no prior turn baseline exists), so wake output
 * or errors that landed before T3 took over the continuation are still inside the inspection
 * window. If a prior trusted baseline exists and the DB identity changed or became untrusted, fails
 * closed as unreadable rather than adopting a new file's `max(idx)`.
 */
export const watchAntigravityContinuationOutcome = Effect.fn(
  "AntigravityTurnOutcome.watchContinuation",
)(function* (profileDirectory: string, sessionId: string, previous?: PromptOutcomeCheck) {
  const prev = previous === undefined ? undefined : promptBaselines.get(previous);
  if (prev !== undefined && prev.sessionId === sessionId && NATIVE_SESSION_ID.test(sessionId)) {
    const segments = [...conversationSegments, `${sessionId}.db`];
    const currentStatus = yield* Effect.tryPromise({
      try: async () => {
        const root = await antigravityProfileRoot(profileDirectory);
        if (root === undefined || root !== prev.root) return { _tag: "mismatch" } as const;
        const dirStatus = await antigravityManagedPathStatus(
          root,
          conversationSegments,
          "directory",
        );
        if (dirStatus._tag === "untrusted") return { _tag: "untrusted" } as const;
        if (dirStatus._tag === "missing") {
          return prev.conversationsDirObserved
            ? ({ _tag: "untrusted" } as const)
            : ({ _tag: "dir_missing" } as const);
        }
        const status = await antigravityManagedPathStatus(root, segments, "file");
        return { _tag: "checked", status } as const;
      },
      catch: sessionLogError,
    }).pipe(Effect.orElseSucceed(() => ({ _tag: "mismatch" }) as const));
    if (currentStatus._tag === "dir_missing") {
      return makeBoundOutcomeCheck({
        root: prev.root,
        sessionId,
        segments,
        identity: prev.identity,
        conversationsDirObserved: false,
        startIndex: prev.consumedStepIndex ?? prev.startIndex,
        turnStartIndex: prev.consumedStepIndex ?? prev.startIndex,
      });
    }
    if (currentStatus._tag !== "checked" || currentStatus.status._tag === "untrusted") {
      yield* Effect.logWarning("The Antigravity session log is not this session's own file.");
      return makeUnreadableOutcomeCheck();
    }
    if (
      prev.identity !== undefined &&
      currentStatus.status._tag === "present" &&
      (currentStatus.status.info.dev !== prev.identity.dev ||
        currentStatus.status.info.ino !== prev.identity.ino)
    ) {
      yield* Effect.logWarning("The Antigravity session log identity changed before continuation.");
      return makeUnreadableOutcomeCheck();
    }
    const identity =
      prev.identity ??
      (currentStatus.status._tag === "present"
        ? { dev: currentStatus.status.info.dev, ino: currentStatus.status.info.ino }
        : undefined);
    const startIndex = prev.consumedStepIndex ?? prev.startIndex;
    return makeBoundOutcomeCheck({
      root: prev.root,
      sessionId,
      segments,
      identity,
      conversationsDirObserved: true,
      startIndex,
      turnStartIndex: startIndex,
      errorAnchors: prev.errorAnchors,
    });
  }
  return yield* watchAntigravityPromptOutcome(profileDirectory, sessionId);
});

/**
 * Inspects native DB tail steps AND detached child/swarm records for unconfirmed or present
 * external side effects before Tier B cold restart or full prompt resend.
 */
export const inspectAntigravitySideEffectRisk = Effect.fn(
  "AntigravityTurnOutcome.inspectSideEffectRisk",
)(function* (input: {
  readonly profileDirectory: string;
  readonly sessionId: string;
  readonly check?: PromptOutcomeCheck;
  readonly outcome?: AntigravityPromptOutcome;
}): Effect.fn.Return<"none" | "unconfirmed_or_present"> {
  if (
    input.outcome !== undefined &&
    getAntigravityOutcomeDetails(input.outcome).sideEffectRisk === "unconfirmed_or_present"
  ) {
    return "unconfirmed_or_present";
  }
  const detachedRisk = yield* readAntigravityDetachedSideEffectRisk({
    profileDirectory: input.profileDirectory,
    rootSessionId: input.sessionId,
  });
  if (detachedRisk === "unconfirmed_or_present") {
    return "unconfirmed_or_present";
  }
  if (!NATIVE_SESSION_ID.test(input.sessionId)) {
    return "none";
  }
  const baseline = input.check === undefined ? undefined : promptBaselines.get(input.check);
  const segments = [...conversationSegments, `${input.sessionId}.db`];
  const inspected = yield* Effect.tryPromise({
    try: async () => {
      const root = await antigravityProfileRoot(input.profileDirectory);
      if (root === undefined) {
        try {
          await NodeFSP.lstat(input.profileDirectory);
          return { _tag: "untrusted" } as const;
        } catch (error) {
          const code = (error as NodeJS.ErrnoException | undefined)?.code;
          return code === "ENOENT" || code === "ENOTDIR"
            ? ({ _tag: "missing" } as const)
            : ({ _tag: "untrusted" } as const);
        }
      }
      const dirStatus = await antigravityManagedPathStatus(root, conversationSegments, "directory");
      if (dirStatus._tag === "untrusted") return { _tag: "untrusted" } as const;
      if (dirStatus._tag === "missing") {
        return baseline?.identity !== undefined
          ? ({ _tag: "untrusted" } as const)
          : ({ _tag: "missing" } as const);
      }
      const dbStatus = await antigravityManagedPathStatus(root, segments, "file");
      if (dbStatus._tag === "untrusted") return { _tag: "untrusted" } as const;
      if (dbStatus._tag === "missing") {
        return baseline?.identity !== undefined
          ? ({ _tag: "untrusted" } as const)
          : ({ _tag: "missing" } as const);
      }
      return { _tag: "file", path: dbStatus.path } as const;
    },
    catch: sessionLogError,
  }).pipe(Effect.orElseSucceed(() => ({ _tag: "untrusted" }) as const));
  if (inspected._tag === "untrusted") return "unconfirmed_or_present";
  if (inspected._tag === "missing") return "none";
  const dbSteps = yield* readSteps(
    inspected.path,
    inspectStepsAfter(baseline?.startIndex ?? -1, baseline?.startIndex ?? -1),
  ).pipe(Effect.orElseSucceed(() => undefined));
  if (dbSteps === undefined || dbSteps.unconfirmedSideEffect) {
    return "unconfirmed_or_present";
  }
  return "none";
});
