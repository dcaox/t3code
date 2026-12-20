import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import { assert, describe, it } from "@effect/vitest";

import {
  ACP_AUTO_RETRY_DELAYS_MS,
  ACP_OPEN_SESSION_RETRY_DELAYS_MS,
  isAutoRetryableOpenSessionError,
  isAutoRetryablePromptError,
  unwrapAcpRequestError,
} from "./acpAutoRetry.ts";

describe("acpAutoRetry", () => {
  it("uses bounded 5-attempt backoff delays (5s -> 15s -> 30s -> 60s -> 60s) for both prompt and cold-open retries", () => {
    assert.deepEqual(ACP_AUTO_RETRY_DELAYS_MS, [5_000, 15_000, 30_000, 60_000, 60_000]);
    assert.deepEqual(ACP_OPEN_SESSION_RETRY_DELAYS_MS, [5_000, 15_000, 30_000, 60_000, 60_000]);
  });

  it("classifies cold session open errors accurately (transient retry vs fail-fast)", () => {
    // Transient transport errors retry, but ProviderSetupError and explicit sign-in transport errors fail fast.
    assert.isTrue(isAutoRetryableOpenSessionError({ _tag: "AcpTransportError", detail: "EOF" }));
    assert.isFalse(
      isAutoRetryableOpenSessionError({
        _tag: "AcpTransportError",
        detail: "incompatible runtime",
        cause: { _tag: "ProviderSetupError" },
      }),
    );
    assert.isFalse(
      isAutoRetryableOpenSessionError({
        _tag: "AcpTransportError",
        detail: "Sign in to Antigravity in Settings before you continue.",
      }),
    );

    // Both AcpRequestError and timeout AcpTransportError for session/load or session/resume must fail fast.
    assert.isFalse(
      isAutoRetryableOpenSessionError({
        _tag: "AcpTransportError",
        method: "session/resume",
        detail: "ACP session/resume timed out after 90s",
      }),
    );
    assert.isFalse(
      isAutoRetryableOpenSessionError({
        _tag: "AcpTransportError",
        method: "session/load",
        detail: "ACP session/load timed out after 90s",
      }),
    );
    assert.isFalse(
      isAutoRetryableOpenSessionError({
        _tag: "AcpRequestError",
        code: -32603,
        method: "session/resume",
        errorMessage: "session not found",
      }),
    );
    assert.isFalse(
      isAutoRetryableOpenSessionError({
        _tag: "AcpRequestError",
        code: -32603,
        method: "session/load",
        errorMessage: "timeout",
      }),
    );

    // Antigravity authenticate fallback ("No browser is available here") retries ONLY when stored token exists.
    const noBrowserAuthError = {
      _tag: "AcpRequestError",
      code: -32603,
      method: "authenticate",
      errorMessage: "No browser is available here (this is a remote (SSH) session).",
    };
    assert.isFalse(isAutoRetryableOpenSessionError(noBrowserAuthError));
    assert.isFalse(
      isAutoRetryableOpenSessionError(noBrowserAuthError, { retrySignInRequired: false }),
    );
    assert.isTrue(
      isAutoRetryableOpenSessionError(noBrowserAuthError, { retrySignInRequired: true }),
    );

    // Permanent codes & errors fail fast.
    assert.isFalse(
      isAutoRetryableOpenSessionError({
        _tag: "AcpRequestError",
        code: -32602,
        method: "initialize",
        errorMessage: "invalid params",
      }),
    );
    assert.isFalse(
      isAutoRetryableOpenSessionError({
        _tag: "AcpRequestError",
        code: -32603,
        method: "authenticate",
        errorMessage: "401 Unauthorized",
      }),
    );
  });

  it("retries transport crashes and transient RPC errors while failing fast on permanent/auth/quota errors", () => {
    const transportFailure = makeProviderFailure({ class: "transport_error", retryable: true });
    assert.isTrue(isAutoRetryablePromptError(transportFailure, new Error("EOF"), false));

    const transientRpc = {
      _tag: "AcpRequestError",
      code: -32603,
      message: "503 Service Unavailable",
    };
    assert.isTrue(
      isAutoRetryablePromptError(
        makeProviderFailure({
          class: "provider_error",
          message: "503 Service Unavailable",
          retryable: true,
        }),
        transientRpc,
        true,
      ),
    );

    // Non-retryable RPC codes (-32601/-32602/-32800), auth, quota, and permanent errors fail fast.
    assert.isFalse(
      isAutoRetryablePromptError(
        makeProviderFailure({ class: "provider_error", message: "invalid params" }),
        { _tag: "AcpRequestError", code: -32602, message: "invalid params" },
        true,
      ),
    );
    assert.isFalse(
      isAutoRetryablePromptError(
        makeProviderFailure({
          class: "permission_error",
          message: "401 Unauthorized",
          retryable: false,
        }),
        { _tag: "AcpRequestError", code: -32603, message: "401 Unauthorized" },
        true,
      ),
    );
    assert.isFalse(
      isAutoRetryablePromptError(
        makeProviderFailure({ class: "usage_limit", message: "429 quota", retryable: true }),
        { _tag: "AcpRequestError", code: -32603, message: "429 quota" },
        true,
      ),
    );
    assert.isFalse(
      isAutoRetryablePromptError(
        makeProviderFailure({
          class: "provider_error",
          message: "context_length_exceeded",
          retryable: true,
        }),
        { _tag: "AcpRequestError", code: -32603, message: "context_length_exceeded" },
        true,
      ),
    );
  });

  it("unwraps AcpRequestError inside ProviderAdapterProtocolError", () => {
    const raw = { _tag: "AcpRequestError", code: -32602 };
    assert.deepEqual(unwrapAcpRequestError(raw), { rawError: raw, isAcpRequestError: true });
  });
});
