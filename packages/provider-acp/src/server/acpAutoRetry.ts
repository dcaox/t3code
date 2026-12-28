import type { OrchestrationV2ProviderFailure } from "@t3tools/contracts/orchestrationV2";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Duration from "effect/Duration";

export const ACP_AUTO_RETRY_MIN_WINDOW_MS = 12 * 60 * 60 * 1_000;
export const ACP_EMPTY_RESPONSE_MAX_RETRIES = 5;
export const ACP_AUTO_RETRY_RECONNECT_AFTER_FAILURES = 2;

const ACP_AUTO_RETRY_RAMP_DELAYS_MS: ReadonlyArray<number> = [
  5_000, 15_000, 30_000, 60_000, 120_000, 300_000, 600_000, 900_000, 1_800_000,
];
const ACP_AUTO_RETRY_STEADY_DELAY_MS = 1_800_000;

export function buildAcpAutoRetryDelaysMs(
  minWindowMs: number = ACP_AUTO_RETRY_MIN_WINDOW_MS,
): ReadonlyArray<number> {
  const delays = [...ACP_AUTO_RETRY_RAMP_DELAYS_MS];
  let totalMs = delays.reduce((sum, delay) => sum + delay, 0);
  while (totalMs < minWindowMs) {
    delays.push(ACP_AUTO_RETRY_STEADY_DELAY_MS);
    totalMs += ACP_AUTO_RETRY_STEADY_DELAY_MS;
  }
  return delays;
}

/**
 * Progressive backoff covering >= 12 hours of transient network/upstream outages:
 * 5s -> 15s -> 30s -> 1m -> 2m -> 5m -> 10m -> 15m -> 30m, then 30m intervals
 * (31 attempts total, 12h 03m 50s cumulative wait window).
 */
export const ACP_AUTO_RETRY_DELAYS_MS: ReadonlyArray<number> = buildAcpAutoRetryDelaysMs();
export const ACP_OPEN_SESSION_RETRY_DELAYS_MS: ReadonlyArray<number> = [
  5_000, 15_000, 30_000, 60_000, 60_000,
];
export const ACP_AUTO_RETRY_PROMPT =
  "The previous response was interrupted by a transient error. Check what has already been completed or executed in this session to avoid repeating side effects, then continue from where you left off.";
export const ACP_EMPTY_RESPONSE_RETRY_PROMPT =
  "Your previous response ended with empty visible text. Do not re-run already-completed tools with side effects; directly provide your complete visible response now.";
export const ACP_MAX_NATIVE_RETRY_INACTIVITY_EXTENSIONS = 4;
export const ACP_AUTO_RETRY_RECONNECT_TIMEOUT = Duration.seconds(30);

const ACP_NON_RETRYABLE_REQUEST_ERROR_CODES = new Set([-32601, -32602, -32800]);
const ACP_SESSION_RESUME_METHODS = new Set(["session/load", "session/resume"]);
const ACP_NO_BROWSER_SIGNIN_PREFIX = "No browser is available here";
const ACP_SIGN_IN_REQUIRED_DETAIL = "Sign in to Antigravity in Settings before you continue.";
const ACP_PERMANENT_ERROR_RE =
  /(?:\b(?:401|403|429)\b|unauthenticated|permission_denied|validation_required|verify your google account|sign in to antigravity|no space left on device|database or disk is full|resource_exhausted|quota_exhausted|invalid_request_error|context[_ ]?length(?:_exceeded)?|token[_ ]?limit|too many tokens|maximum context|payload (?:size|too large)|thought_signature|invalid\s+`?signature`?)/i;
const ACP_TRANSIENT_ERROR_RE =
  /(?:\b50[0234]\b|unavailable|internal error|service unavailable|bad gateway|gateway timeout|unexpected eof|(?<![a-z0-9_])eof(?![a-z0-9_])|econnreset|connection reset|broken pipe|etimedout|timeout|timed out|network|socket hang up|stream|closed|exited|disconnected|transport)/i;
const ACP_KNOWN_TRANSIENT_ERROR_BANNER_RE =
  /^There was a network issue connecting to the server, please try again\.?$/i;
const MAX_PERMANENT_ERROR_CAUSE_DEPTH = 4;

function isPermanentErrorText(
  text: string,
  options?: { readonly allowNoBrowserSignIn?: boolean },
): boolean {
  if (text.length === 0) return false;
  return (
    text === ACP_SIGN_IN_REQUIRED_DETAIL ||
    ACP_PERMANENT_ERROR_RE.test(text) ||
    (options?.allowNoBrowserSignIn !== true && text.includes(ACP_NO_BROWSER_SIGNIN_PREFIX))
  );
}

/**
 * Shared permanent-error detector used by both cold session open and prompt/reconnect auto-retry.
 * Inspects structured tags, explicit `retryable === false`, storage-full exits, failure classes,
 * detail/message text, and nested `cause` chains before allowing transport-level reconnect retries.
 */
export function isPermanentAcpError(
  error: unknown,
  options?: { readonly allowNoBrowserSignIn?: boolean },
  depth = 0,
): boolean {
  if (depth > MAX_PERMANENT_ERROR_CAUSE_DEPTH || error === null || error === undefined) {
    return false;
  }
  if (typeof error === "string") {
    return isPermanentErrorText(error, options);
  }
  if (typeof error !== "object") {
    return false;
  }
  const record = error as Record<string, unknown>;
  if (record._tag === "ProviderSetupError") {
    return true;
  }
  if (record.retryable === false || record.reason === "storageFull") {
    return true;
  }
  if (
    record.class === "usage_limit" ||
    record.class === "permission_error" ||
    record.class === "validation_error"
  ) {
    return true;
  }
  if (
    record._tag === "AcpRequestError" &&
    typeof record.code === "number" &&
    ACP_NON_RETRYABLE_REQUEST_ERROR_CODES.has(record.code)
  ) {
    return true;
  }
  if (typeof record.detail === "string" && isPermanentErrorText(record.detail, options)) {
    return true;
  }
  if (
    typeof record.errorMessage === "string" &&
    isPermanentErrorText(record.errorMessage, options)
  ) {
    return true;
  }
  const message =
    typeof record.message === "string"
      ? record.message
      : error instanceof Error
        ? error.message
        : "";
  if (isPermanentErrorText(message, options)) {
    return true;
  }
  if ("cause" in record && record.cause !== error) {
    return isPermanentAcpError(record.cause, options, depth + 1);
  }
  return false;
}

export function isKnownTransientErrorBannerText(text: string): boolean {
  return ACP_KNOWN_TRANSIENT_ERROR_BANNER_RE.test(text.trim());
}

export function isAutoRetryableOpenSessionError(
  error: unknown,
  options?: { readonly retrySignInRequired?: boolean },
): boolean {
  if (typeof error !== "object" || error === null || !("_tag" in error)) {
    return false;
  }
  const method =
    "method" in error && typeof (error as { readonly method?: unknown }).method === "string"
      ? (error as { readonly method: string }).method
      : undefined;
  // Both AcpRequestError and timeout AcpTransportError for session/load or session/resume must fail
  // fast so the adapter falls back to a fresh session with context handoff instead of retrying.
  if (method !== undefined && ACP_SESSION_RESUME_METHODS.has(method)) {
    return false;
  }
  const tag = (error as { readonly _tag?: unknown })._tag;
  if (tag === "AcpTransportError") {
    return !isPermanentAcpError(error);
  }
  if (tag === "AcpRequestError") {
    if (isPermanentAcpError(error, { allowNoBrowserSignIn: true })) {
      return false;
    }
    const code = (error as { readonly code?: unknown }).code;
    const message =
      "errorMessage" in error &&
      typeof (error as { readonly errorMessage?: unknown }).errorMessage === "string"
        ? (error as { readonly errorMessage: string }).errorMessage
        : error instanceof Error
          ? error.message
          : "";
    const looksLikeSignInRequired =
      code === -32000 || (code === -32603 && message.startsWith(ACP_NO_BROWSER_SIGNIN_PREFIX));
    if (looksLikeSignInRequired) {
      return method === "authenticate" && options?.retrySignInRequired === true;
    }
    return ACP_TRANSIENT_ERROR_RE.test(message) || code === -32603;
  }
  return false;
}

export function unwrapAcpRequestError(err: unknown): {
  readonly rawError: unknown;
  readonly isAcpRequestError: boolean;
} {
  const candidate =
    err instanceof ProviderAdapter.ProviderAdapterProtocolError && err.cause !== undefined
      ? err.cause
      : err;
  const isRequestError =
    typeof candidate === "object" &&
    candidate !== null &&
    "_tag" in candidate &&
    (candidate as { readonly _tag?: unknown })._tag === "AcpRequestError";
  return { rawError: candidate, isAcpRequestError: isRequestError };
}

export function isAutoRetryablePromptError(
  failure: OrchestrationV2ProviderFailure,
  rawError: unknown,
  agentAnswered: boolean,
): boolean {
  if (
    failure.class === "usage_limit" ||
    failure.class === "permission_error" ||
    failure.class === "validation_error" ||
    failure.retryable === false
  ) {
    return false;
  }
  if (isPermanentAcpError(rawError) || isPermanentAcpError(failure.message)) {
    return false;
  }
  if (!agentAnswered) {
    // Process exit, broken pipe, or lost transport -> reconnect to the same conversationId.
    return true;
  }
  if (
    typeof rawError === "object" &&
    rawError !== null &&
    "_tag" in rawError &&
    (rawError as { readonly _tag?: unknown })._tag === "AcpRequestError"
  ) {
    const code = (rawError as { readonly code?: unknown }).code;
    if (typeof code === "number" && ACP_NON_RETRYABLE_REQUEST_ERROR_CODES.has(code)) {
      return false;
    }
    const rawErrorMessage =
      "errorMessage" in rawError &&
      typeof (rawError as { readonly errorMessage?: unknown }).errorMessage === "string"
        ? (rawError as { readonly errorMessage: string }).errorMessage
        : "";
    const text = `${failure.message} ${rawError instanceof Error ? rawError.message : ""} ${rawErrorMessage}`;
    if (failure.retryable === true || ACP_TRANSIENT_ERROR_RE.test(text)) return true;
    // -32000 is commonly auth/sign-in required unless explicitly flagged retryable/transient above.
    return code === -32603;
  }
  return failure.retryable === true;
}
