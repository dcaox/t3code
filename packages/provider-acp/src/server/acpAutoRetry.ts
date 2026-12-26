import type { OrchestrationV2ProviderFailure } from "@t3tools/contracts/orchestrationV2";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Duration from "effect/Duration";

export const ACP_AUTO_RETRY_DELAYS_MS: ReadonlyArray<number> = [
  5_000, 15_000, 30_000, 60_000, 60_000,
];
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
  /(?:401|403|unauthenticated|permission_denied|429|resource_exhausted|quota_exhausted|invalid_request_error|context[_ ]?length(?:_exceeded)?|token[_ ]?limit|too many tokens|maximum context|payload (?:size|too large)|thought_signature|invalid\s+`?signature`?)/i;
const ACP_TRANSIENT_ERROR_RE =
  /(?:\b50[0234]\b|unavailable|internal error|service unavailable|bad gateway|gateway timeout|unexpected eof|(?<![a-z0-9_])eof(?![a-z0-9_])|econnreset|connection reset|broken pipe|etimedout|timeout|timed out|network|socket hang up|stream|closed|exited|disconnected|transport)/i;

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
    const cause = (error as { readonly cause?: unknown }).cause;
    if (
      typeof cause === "object" &&
      cause !== null &&
      "_tag" in cause &&
      (cause as { readonly _tag?: unknown })._tag === "ProviderSetupError"
    ) {
      return false;
    }
    const detail =
      "detail" in error && typeof (error as { readonly detail?: unknown }).detail === "string"
        ? (error as { readonly detail: string }).detail
        : "";
    if (detail === ACP_SIGN_IN_REQUIRED_DETAIL || ACP_PERMANENT_ERROR_RE.test(detail)) {
      return false;
    }
    return true;
  }
  if (tag === "AcpRequestError") {
    const code = (error as { readonly code?: unknown }).code;
    if (typeof code === "number" && ACP_NON_RETRYABLE_REQUEST_ERROR_CODES.has(code)) {
      return false;
    }
    const message =
      "errorMessage" in error &&
      typeof (error as { readonly errorMessage?: unknown }).errorMessage === "string"
        ? (error as { readonly errorMessage: string }).errorMessage
        : error instanceof Error
          ? error.message
          : "";
    if (ACP_PERMANENT_ERROR_RE.test(message)) {
      return false;
    }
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
    const text = `${failure.message} ${rawError instanceof Error ? rawError.message : ""}`;
    if (ACP_PERMANENT_ERROR_RE.test(text)) return false;
    if (failure.retryable === true || ACP_TRANSIENT_ERROR_RE.test(text)) return true;
    return code === -32603 || code === -32000;
  }
  return failure.retryable === true;
}
