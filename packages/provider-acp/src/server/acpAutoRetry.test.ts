import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import { assert, describe, it } from "@effect/vitest";
import * as EffectAcpErrors from "effect-acp/errors";

import {
  ACP_AUTO_RETRY_DELAYS_MS,
  ACP_AUTO_RETRY_MIN_WINDOW_MS,
  ACP_EMPTY_RESPONSE_MAX_RETRIES,
  ACP_OPEN_SESSION_RETRY_DELAYS_MS,
  buildAcpAutoRetryDelaysMs,
  isAutoRetryableOpenSessionError,
  isAutoRetryablePromptError,
  isKnownTransientErrorBannerText,
  isPermanentAcpError,
  unwrapAcpRequestError,
} from "./acpAutoRetry.ts";

describe("acpAutoRetry", () => {
  it("uses progressive backoff covering >= 12 hours for prompt retries and bounded cold-open retries", () => {
    const expectedRamp = [
      5_000, 15_000, 30_000, 60_000, 120_000, 300_000, 600_000, 900_000, 1_800_000,
    ];
    assert.deepEqual(ACP_AUTO_RETRY_DELAYS_MS.slice(0, expectedRamp.length), expectedRamp);
    assert.isTrue(
      ACP_AUTO_RETRY_DELAYS_MS.slice(expectedRamp.length).every((delay) => delay === 1_800_000),
    );
    for (let i = 1; i < ACP_AUTO_RETRY_DELAYS_MS.length; i += 1) {
      assert.isAtLeast(ACP_AUTO_RETRY_DELAYS_MS[i]!, ACP_AUTO_RETRY_DELAYS_MS[i - 1]!);
    }
    const totalWindowMs = ACP_AUTO_RETRY_DELAYS_MS.reduce((sum, delay) => sum + delay, 0);
    assert.isAtLeast(totalWindowMs, ACP_AUTO_RETRY_MIN_WINDOW_MS);
    assert.equal(ACP_AUTO_RETRY_MIN_WINDOW_MS, 12 * 60 * 60 * 1_000);
    assert.equal(ACP_AUTO_RETRY_DELAYS_MS.length, 31);
    assert.equal(totalWindowMs, 43_430_000); // 12h 03m 50s
    assert.equal(ACP_EMPTY_RESPONSE_MAX_RETRIES, 5);
    assert.deepEqual(ACP_OPEN_SESSION_RETRY_DELAYS_MS, [5_000, 15_000, 30_000, 60_000, 60_000]);

    const custom24h = buildAcpAutoRetryDelaysMs(24 * 60 * 60 * 1_000);
    assert.isAtLeast(
      custom24h.reduce((sum, delay) => sum + delay, 0),
      24 * 60 * 60 * 1_000,
    );
  });

  it("recognizes known Antigravity transient network error banner text", () => {
    assert.isTrue(
      isKnownTransientErrorBannerText(
        "There was a network issue connecting to the server, please try again.",
      ),
    );
    assert.isTrue(
      isKnownTransientErrorBannerText(
        "  There was a network issue connecting to the server, please try again. \n",
      ),
    );
    assert.isFalse(isKnownTransientErrorBannerText("Normal assistant reply."));
    assert.isFalse(
      isKnownTransientErrorBannerText(
        "Here is the fix. Note: There was a network issue connecting to the server, please try again.",
      ),
    );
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
    // Explicit retryable: false (e.g. disk full, account verification) and sign-in errors must fail fast.
    assert.isFalse(
      isAutoRetryablePromptError(
        makeProviderFailure({
          class: "provider_error",
          code: "provider_storage_full",
          message: "disk is full",
          retryable: false,
        }),
        new Error("SIGABRT"),
        false,
      ),
    );
    assert.isFalse(
      isAutoRetryablePromptError(
        makeProviderFailure({
          class: "permission_error",
          code: "VALIDATION_REQUIRED",
          message: "Verify your Google account, then retry this turn.",
          retryable: false,
        }),
        { _tag: "AcpRequestError", code: -32603, errorMessage: "VALIDATION_REQUIRED" },
        true,
      ),
    );
    assert.isFalse(
      isAutoRetryablePromptError(
        makeProviderFailure({
          class: "provider_error",
          message: "Authentication required",
          retryable: null,
        }),
        {
          _tag: "AcpRequestError",
          code: -32000,
          errorMessage: "No browser is available here",
        },
        true,
      ),
    );
    // Transient network issue (AntigravityTurnOutcome NETWORK_ERROR) with retryable: true retries.
    assert.isTrue(
      isAutoRetryablePromptError(
        makeProviderFailure({
          class: "transport_error",
          code: "NETWORK_ERROR",
          message: "There was a network issue connecting to Antigravity. Retry this turn.",
          retryable: true,
        }),
        makeProviderFailure({
          class: "transport_error",
          code: "NETWORK_ERROR",
          message: "There was a network issue connecting to Antigravity. Retry this turn.",
          retryable: true,
        }),
        true,
      ),
    );
  });

  it("unwraps AcpRequestError inside ProviderAdapterProtocolError", () => {
    const raw = { _tag: "AcpRequestError", code: -32602 };
    assert.deepEqual(unwrapAcpRequestError(raw), { rawError: raw, isAcpRequestError: true });
  });

  it("fails fast on real AcpTransportError wrapping auth/setup/disk-full/retryable:false on reconnect while keeping transient transport reconnects retryable", () => {
    const transportFailure = makeProviderFailure({ class: "transport_error", retryable: true });

    // Real AcpTransportError for 401/auth/sign-in -> must fail fast even with agentAnswered=false.
    const auth401 = new EffectAcpErrors.AcpTransportError({
      detail: "HTTP 401 Unauthorized from upstream",
      cause: "401 Unauthorized",
    });
    const signInRequired = new EffectAcpErrors.AcpTransportError({
      detail: "Sign in to Antigravity in Settings before you continue.",
      cause: "sign_in_required",
    });
    const noBrowserSignIn = new EffectAcpErrors.AcpTransportError({
      detail: "No browser is available here (SSH session)",
      cause: "no_browser",
    });
    assert.isTrue(isPermanentAcpError(auth401));
    assert.isFalse(isAutoRetryablePromptError(transportFailure, auth401, false));
    assert.isFalse(isAutoRetryableOpenSessionError(auth401));
    assert.isFalse(isAutoRetryablePromptError(transportFailure, signInRequired, false));
    assert.isFalse(isAutoRetryableOpenSessionError(signInRequired));
    assert.isFalse(isAutoRetryablePromptError(transportFailure, noBrowserSignIn, false));
    assert.isFalse(isAutoRetryableOpenSessionError(noBrowserSignIn));

    // Real AcpTransportError wrapping ProviderSetupError -> must fail fast.
    const setupWrapped = new EffectAcpErrors.AcpTransportError({
      detail: "Incompatible Antigravity runtime",
      cause: { _tag: "ProviderSetupError", detail: "Antigravity CLI not found" },
    });
    assert.isTrue(isPermanentAcpError(setupWrapped));
    assert.isFalse(isAutoRetryablePromptError(transportFailure, setupWrapped, false));
    assert.isFalse(isAutoRetryableOpenSessionError(setupWrapped));

    // Real AcpTransportError for disk full (detail or structured storageFull cause) -> must fail fast.
    const diskFullDetail = new EffectAcpErrors.AcpTransportError({
      detail: "SQLite write failed: database or disk is full",
      cause: "disk_full",
    });
    const diskFullNoSpace = new EffectAcpErrors.AcpTransportError({
      detail: "write error: no space left on device",
      cause: "enospc",
    });
    const diskFullCause = new EffectAcpErrors.AcpTransportError({
      detail: "ACP process exited unexpectedly",
      cause: new EffectAcpErrors.AcpProcessExitedError({
        code: 2,
        cause: { reason: "storageFull" },
      }),
    });
    assert.isFalse(isAutoRetryablePromptError(transportFailure, diskFullDetail, false));
    assert.isFalse(isAutoRetryableOpenSessionError(diskFullDetail));
    assert.isFalse(isAutoRetryablePromptError(transportFailure, diskFullNoSpace, false));
    assert.isFalse(isAutoRetryablePromptError(transportFailure, diskFullCause, false));
    assert.isFalse(isAutoRetryableOpenSessionError(diskFullCause));

    // Real AcpTransportError with explicit retryable: false in nested cause -> must fail fast.
    const explicitNonRetryable = new EffectAcpErrors.AcpTransportError({
      detail: "transport closed",
      cause: { retryable: false, message: "Fatal startup error" },
    });
    assert.isFalse(isAutoRetryablePromptError(transportFailure, explicitNonRetryable, false));
    assert.isFalse(isAutoRetryableOpenSessionError(explicitNonRetryable));

    // Real transient AcpTransportError -> MUST remain retryable on both cold open and reconnect.
    const transientEof = new EffectAcpErrors.AcpTransportError({
      detail: "Unexpected EOF while reading from ACP transport",
      cause: "eof",
    });
    const reconnectTimeout = new EffectAcpErrors.AcpTransportError({
      detail: "ACP session reconnect timed out after 30s.",
      cause: "reconnect_timeout",
    });
    assert.isFalse(isPermanentAcpError(transientEof));
    assert.isTrue(isAutoRetryablePromptError(transportFailure, transientEof, false));
    assert.isTrue(isAutoRetryableOpenSessionError(transientEof));
    assert.isFalse(isPermanentAcpError(reconnectTimeout));
    assert.isTrue(isAutoRetryablePromptError(transportFailure, reconnectTimeout, false));
    assert.isTrue(isAutoRetryableOpenSessionError(reconnectTimeout));

    // Port numbers containing 401/403/429 substrings (e.g. 54291, 40123, 40327) must NOT be
    // misclassified as permanent HTTP 401/403/429 errors.
    for (const port of [54281, 54291, 40123, 40327]) {
      const portReset = new EffectAcpErrors.AcpProcessExitedError({
        code: 1,
        cause: `read tcp 127.0.0.1:${port}->10.0.0.1:443: read: connection reset by peer`,
      });
      const portResetTransport = new EffectAcpErrors.AcpTransportError({
        detail: `read tcp 127.0.0.1:${port}->10.0.0.1:443: read: connection reset by peer`,
        cause: portReset,
      });
      assert.isFalse(isPermanentAcpError(portReset), `port ${port} must not be permanent`);
      assert.isTrue(
        isAutoRetryablePromptError(transportFailure, portReset, false),
        `port ${port} must remain retryable on prompt`,
      );
      assert.isTrue(
        isAutoRetryableOpenSessionError(portResetTransport),
        `port ${port} must remain retryable on openSession`,
      );
    }

    // Standalone HTTP 401/403/429 status codes must STILL fail fast.
    for (const statusMsg of [
      "HTTP 401 Unauthorized",
      "upstream returned status=403 forbidden",
      "request rejected with code 429 too many requests",
    ]) {
      const statusErr = new EffectAcpErrors.AcpTransportError({
        detail: statusMsg,
        cause: "http_status",
      });
      assert.isTrue(isPermanentAcpError(statusErr), `${statusMsg} must be permanent`);
      assert.isFalse(isAutoRetryablePromptError(transportFailure, statusErr, false));
      assert.isFalse(isAutoRetryableOpenSessionError(statusErr));
    }
  });
});
