import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import { assert, describe, it } from "@effect/vitest";

import {
  ACP_AUTO_RETRY_DELAYS_MS,
  isAutoRetryablePromptError,
  unwrapAcpRequestError,
} from "./acpAutoRetry.ts";

describe("acpAutoRetry", () => {
  it("uses bounded 5-attempt backoff delays (5s -> 15s -> 30s -> 60s -> 60s)", () => {
    assert.deepEqual(ACP_AUTO_RETRY_DELAYS_MS, [5_000, 15_000, 30_000, 60_000, 60_000]);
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
