import type { AssetResource } from "@t3tools/contracts/assets";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { formatBytes } from "@t3tools/shared/formatBytes";
import {
  PERFETTO_ROUTE_PREFIX,
  PERFETTO_WASM_MAX_GZIP_BYTES,
  PERFETTO_WASM_MAX_RAW_BYTES,
} from "@t3tools/shared/perfetto";
import { ActivityIcon, CpuIcon, ExternalLinkIcon, Globe2, RefreshCwIcon } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { useAssetUrlRefresh, useAssetUrlState } from "~/assets/assetUrls";
import { Spinner } from "~/components/ui/spinner";

import { FileSurfaceAction, FileSurfaceFailure, FileSurfaceLoading } from "./fileSurfaceChrome";

const PERFETTO_PUBLIC_UI_ORIGIN = "https://ui.perfetto.dev";
const PERFETTO_HANDSHAKE_POLL_MS = 200;
const PERFETTO_HANDSHAKE_TIMEOUT_MS = 20_000;
const PERFETTO_STATUS_POLL_MS = 700;

type PerfettoMode = "auto" | "wasm" | "rpc";
type ResolvedPerfettoMode = "wasm" | "rpc";

interface CreateSessionResponse {
  readonly mode: ResolvedPerfettoMode | "unavailable";
  readonly status: "starting" | "ready" | "error";
  readonly uiUrl: string;
  readonly sizeBytes: number;
  readonly fileName: string;
  readonly rpcAvailable: boolean;
  readonly localUiAvailable: boolean;
  readonly sessionId?: string;
  readonly token?: string;
  readonly error?: string;
  readonly stderrTail?: string;
}

interface SessionStatusResponse {
  readonly status: "starting" | "ready" | "error" | "closed";
  readonly elapsedMs?: number;
  readonly error?: string;
  readonly stderrTail?: string;
}

export interface PerfettoTracePreviewProps {
  readonly environmentId: EnvironmentId;
  readonly threadRef: ScopedThreadRef;
  readonly draft: boolean;
  readonly absolutePath: string;
  readonly workspaceRoot: string;
  readonly name: string;
  readonly workspaceMutationId: string | null;
  readonly refreshRevision: number;
}

// Pop-out thread windows render via React Portal while code executes in the main window.
// Perfetto checks `event.source === window.parent`, so post from the iframe's actual owner window.
const popoutPosters = new WeakMap<
  Window,
  (target: Window, message: unknown, targetOrigin: string, transfer?: Transferable[]) => void
>();

function postMessageFromOwner(
  view: Window,
  target: Window,
  message: unknown,
  targetOrigin: string,
  transfer?: Transferable[],
): void {
  let post = view === window ? undefined : popoutPosters.get(view);
  if (view !== window && post === undefined) {
    const script = view.document.createElement("script");
    script.textContent =
      "window.t3PerfettoPostMessage=function(t,m,o,x){if(x&&x.length){t.postMessage(m,o,x)}else{t.postMessage(m,o)}}";
    view.document.head.append(script);
    script.remove();
    const posted: unknown = Reflect.get(view, "t3PerfettoPostMessage");
    if (typeof posted === "function") {
      post = (to, data, origin, xfer) => Reflect.apply(posted, undefined, [to, data, origin, xfer]);
      popoutPosters.set(view, post);
    }
  }
  if (post !== undefined) {
    post(target, message, targetOrigin, transfer);
  } else if (transfer && transfer.length > 0) {
    target.postMessage(message, targetOrigin, transfer);
  } else {
    target.postMessage(message, targetOrigin);
  }
}

function buildTraceAssetResource(props: {
  readonly threadRef: ScopedThreadRef;
  readonly draft: boolean;
  readonly absolutePath: string;
  readonly workspaceRoot: string;
}): AssetResource {
  return props.draft
    ? {
        _tag: "draft-workspace-file",
        cwd: props.workspaceRoot,
        path: props.absolutePath,
        disposition: "attachment",
      }
    : {
        _tag: "media-file",
        threadId: props.threadRef.threadId,
        path: props.absolutePath,
        disposition: "attachment",
      };
}

function wasmByteLimitForPath(filePath: string): number {
  return filePath.trim().toLowerCase().endsWith(".gz")
    ? PERFETTO_WASM_MAX_GZIP_BYTES
    : PERFETTO_WASM_MAX_RAW_BYTES;
}

function closeRemoteSession(httpBaseUrl: string, sessionId: string, token: string): void {
  const url = `${httpBaseUrl}${PERFETTO_ROUTE_PREFIX}/sessions/${encodeURIComponent(
    sessionId,
  )}/${encodeURIComponent(token)}/close`;
  try {
    void fetch(url, { method: "POST", keepalive: true }).catch(() => undefined);
  } catch {
    // Ignore teardown failures when unloading.
  }
}

async function fetchArrayBufferWithProgress(
  url: string,
  signal: AbortSignal,
  maxBytes: number | null,
  onProgress: (loaded: number, total: number | null) => void,
): Promise<ArrayBuffer> {
  const response = await fetch(url, { signal });
  if (!response.ok) {
    throw new Error(`Failed to fetch trace file (HTTP ${response.status}).`);
  }
  const contentLengthHeader = response.headers.get("content-length");
  const totalBytes =
    contentLengthHeader !== null && /^\d+$/.test(contentLengthHeader)
      ? Number(contentLengthHeader)
      : null;

  if (maxBytes !== null && totalBytes !== null && totalBytes > maxBytes) {
    throw new Error(
      `Trace (${formatBytes(totalBytes)}) exceeds browser WASM limit (${formatBytes(maxBytes)}). Install trace_processor_shell on the host or switch to Server RPC.`,
    );
  }

  if (!response.body) {
    const buffer = await response.arrayBuffer();
    if (maxBytes !== null && buffer.byteLength > maxBytes) {
      throw new Error(
        `Trace (${formatBytes(buffer.byteLength)}) exceeds browser WASM limit (${formatBytes(maxBytes)}).`,
      );
    }
    onProgress(buffer.byteLength, buffer.byteLength);
    return buffer;
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let loaded = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        loaded += value.byteLength;
        if (maxBytes !== null && loaded > maxBytes) {
          void reader.cancel();
          throw new Error(
            `Trace exceeds browser WASM limit (${formatBytes(maxBytes)}). Install trace_processor_shell on the host or switch to Server RPC.`,
          );
        }
        chunks.push(value);
        onProgress(loaded, totalBytes);
      }
    }
  } catch (err) {
    void reader.cancel().catch(() => undefined);
    throw err;
  }

  const merged = new Uint8Array(loaded);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged.buffer;
}

export function PerfettoTracePreview(props: PerfettoTracePreviewProps) {
  const resource = useMemo(
    () =>
      buildTraceAssetResource({
        threadRef: props.threadRef,
        draft: props.draft,
        absolutePath: props.absolutePath,
        workspaceRoot: props.workspaceRoot,
      }),
    [props.threadRef, props.draft, props.absolutePath, props.workspaceRoot],
  );
  // Pass workspaceMutationId so AssetAccess can detect actual file changes via fileRevision,
  // while our viewer lifecycle below keys on stable fileRevision instead of raw mutation churn.
  const assetRevision = `${props.workspaceMutationId ?? "none"}:${props.refreshRevision}`;
  const assetUrl = useAssetUrlState(props.environmentId, resource, assetRevision);
  const refreshAssetUrl = useAssetUrlRefresh(props.environmentId, resource);

  const [preferredMode, setPreferredMode] = useState<PerfettoMode>("auto");
  const [allowOversizedWasm, setAllowOversizedWasm] = useState(false);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [activeMode, setActiveMode] = useState<ResolvedPerfettoMode | null>(null);
  const [rpcAvailable, setRpcAvailable] = useState(false);
  const [sizeBytes, setSizeBytes] = useState<number | null>(null);
  const [fallbackNotice, setFallbackNotice] = useState<string | null>(null);
  const [stage, setStage] = useState<
    "initializing" | "downloading" | "server-loading" | "posting" | "ready" | "error"
  >("initializing");
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [progressText, setProgressText] = useState<string>("Preparing Perfetto viewer…");
  const [iframeSrc, setIframeSrc] = useState<string | null>(null);
  const [iframeKey, setIframeKey] = useState(0);
  const [rpcUnavailableForLargeFile, setRpcUnavailableForLargeFile] = useState(false);

  const containerRef = useRef<HTMLDivElement | null>(null);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const pendingBufferRef = useRef<{
    buffer: ArrayBuffer;
    title: string;
    fileName: string;
    targetOrigin: string;
  } | null>(null);
  const activeSessionRef = useRef<{
    httpBaseUrl: string;
    sessionId: string;
    token: string;
    uiOrigin: string;
    detachedToTab: boolean;
  } | null>(null);

  // Retain the first signed URL for a given (path, fileRevision, explicit refresh) so
  // unrelated workspace mutations or background URL renewals do not tear down an open trace.
  const stableContentKey =
    assetUrl._tag === "Success"
      ? JSON.stringify([
          props.environmentId,
          props.absolutePath,
          assetUrl.fileRevision ?? "static",
          props.refreshRevision,
        ])
      : null;
  const [committedAsset, setCommittedAsset] = useState<{
    readonly key: string;
    readonly url: string;
  } | null>(null);

  if (
    assetUrl._tag === "Success" &&
    !assetUrl.waiting &&
    stableContentKey !== null &&
    committedAsset?.key !== stableContentKey
  ) {
    setCommittedAsset({ key: stableContentKey, url: assetUrl.url });
  }

  const fileName = useMemo(() => props.name.split(/[\\/]/).at(-1) || props.name, [props.name]);

  const getOwnerWindow = useCallback(
    () => containerRef.current?.ownerDocument.defaultView ?? window,
    [],
  );

  const releaseActiveSession = useCallback(() => {
    const current = activeSessionRef.current;
    if (!current) return;
    activeSessionRef.current = null;
    if (!current.detachedToTab) {
      closeRemoteSession(current.httpBaseUrl, current.sessionId, current.token);
    }
  }, []);

  // Ensure server-side trace_processor_shell is cleaned up if the owner window (main or popout) closes.
  useEffect(() => {
    const ownerWin = getOwnerWindow();
    const handleUnload = () => releaseActiveSession();
    ownerWin.addEventListener("pagehide", handleUnload);
    return () => {
      ownerWin.removeEventListener("pagehide", handleUnload);
      releaseActiveSession();
    };
  }, [getOwnerWindow, releaseActiveSession]);

  // Main lifecycle: only re-runs on actual trace content change, mode switch, or explicit reload.
  useEffect(() => {
    if (committedAsset === null) return;
    const signedUrl = committedAsset.url;
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(signedUrl, getOwnerWindow().location.href);
    } catch {
      setStage("error");
      setErrorMessage("Invalid trace asset URL.");
      return;
    }

    const httpBaseUrl = parsedUrl.origin;
    const assetPath = `${parsedUrl.pathname}${parsedUrl.search}`;
    const abortController = new AbortController();
    let cancelled = false;

    releaseActiveSession();
    pendingBufferRef.current = null;
    setErrorMessage(null);
    setFallbackNotice(null);
    setRpcUnavailableForLargeFile(false);
    setIframeSrc(null);
    setStage("initializing");
    setProgressText("Negotiating Perfetto engine…");

    const run = async () => {
      let sessionInfo: CreateSessionResponse;
      const res = await fetch(`${httpBaseUrl}${PERFETTO_ROUTE_PREFIX}/sessions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ assetPath, preferredMode }),
        signal: abortController.signal,
      });

      if (res.status === 404 && preferredMode !== "rpc") {
        // Only fall back to public ui.perfetto.dev when an older host does not expose /api/perfetto/sessions.
        sessionInfo = {
          mode: "wasm",
          status: "ready",
          uiUrl: PERFETTO_PUBLIC_UI_ORIGIN,
          sizeBytes: 0,
          fileName,
          rpcAvailable: false,
          localUiAvailable: false,
        };
        setFallbackNotice("Host has no Perfetto RPC endpoint; using ui.perfetto.dev WASM.");
      } else if (!res.ok) {
        const errJson = (await res.json().catch(() => null)) as { error?: string } | null;
        throw new Error(
          errJson?.error ?? `Failed to initialize Perfetto session (HTTP ${res.status}).`,
        );
      } else {
        sessionInfo = (await res.json()) as CreateSessionResponse;
      }

      if (cancelled) {
        if (sessionInfo.mode === "rpc" && sessionInfo.sessionId && sessionInfo.token) {
          closeRemoteSession(httpBaseUrl, sessionInfo.sessionId, sessionInfo.token);
        }
        return;
      }

      setRpcAvailable(sessionInfo.rpcAvailable);
      if (sessionInfo.sizeBytes > 0) setSizeBytes(sessionInfo.sizeBytes);

      if (sessionInfo.mode === "unavailable") {
        setActiveMode(null);
        setRpcUnavailableForLargeFile(true);
        setStage("error");
        setErrorMessage(
          sessionInfo.error ??
            "Trace exceeds browser WASM limit and server trace_processor_shell is not installed on this host.",
        );
        return;
      }

      setActiveMode(sessionInfo.mode);
      const resolvedUiUrl = new URL(sessionInfo.uiUrl, httpBaseUrl).href;
      const uiOrigin = new URL(resolvedUiUrl).origin;

      if (sessionInfo.mode === "rpc") {
        if (!sessionInfo.sessionId || !sessionInfo.token) {
          setStage("error");
          setErrorMessage(sessionInfo.error ?? "Server did not return a Perfetto RPC session.");
          return;
        }
        activeSessionRef.current = {
          httpBaseUrl,
          sessionId: sessionInfo.sessionId,
          token: sessionInfo.token,
          uiOrigin,
          detachedToTab: false,
        };

        let status = sessionInfo.status;
        let lastError = sessionInfo.error;
        let lastStderr = sessionInfo.stderrTail;

        while (!cancelled && status === "starting") {
          setStage("server-loading");
          const sizeLabel =
            sessionInfo.sizeBytes > 0 ? ` (${formatBytes(sessionInfo.sizeBytes)})` : "";
          setProgressText(`Loading trace${sizeLabel} in server trace_processor…`);
          await new Promise((resolve) => setTimeout(resolve, PERFETTO_STATUS_POLL_MS));
          if (cancelled) return;
          const statusRes = await fetch(
            `${httpBaseUrl}${PERFETTO_ROUTE_PREFIX}/sessions/${encodeURIComponent(
              sessionInfo.sessionId,
            )}/${encodeURIComponent(sessionInfo.token)}/status`,
            { signal: abortController.signal },
          );
          if (!statusRes.ok) {
            throw new Error(`Perfetto session status check failed (HTTP ${statusRes.status}).`);
          }
          const poll = (await statusRes.json()) as SessionStatusResponse;
          status = poll.status === "closed" ? "error" : poll.status;
          lastError = poll.error;
          lastStderr = poll.stderrTail;
          if (status === "starting" && poll.elapsedMs !== undefined) {
            setProgressText(
              `Loading trace${sizeLabel} in server trace_processor… ${Math.max(1, Math.round(poll.elapsedMs / 1000))}s`,
            );
          }
        }

        if (cancelled) return;
        if (status !== "ready") {
          setStage("error");
          setErrorMessage(
            lastStderr
              ? `${lastError ?? "trace_processor_shell failed"}\n${lastStderr}`
              : (lastError ?? "Server trace_processor failed to load trace."),
          );
          return;
        }

        setIframeSrc(resolvedUiUrl);
        setIframeKey((k) => k + 1);
        setStage("ready");
        return;
      }

      // Phase 1: Browser WASM mode — enforce size safety cap unless explicitly overridden by user.
      const maxBytes = allowOversizedWasm ? null : wasmByteLimitForPath(props.absolutePath);
      setStage("downloading");
      setProgressText("Downloading trace for browser Perfetto WASM…");
      const buffer = await fetchArrayBufferWithProgress(
        signedUrl,
        abortController.signal,
        maxBytes,
        (loaded, total) => {
          if (cancelled) return;
          if (total && total > 0) {
            setSizeBytes(total);
            const pct = Math.min(100, Math.round((loaded / total) * 100));
            setProgressText(
              `Downloading trace… ${formatBytes(loaded)} / ${formatBytes(total)} (${pct}%)`,
            );
          } else {
            setSizeBytes(loaded);
            setProgressText(`Downloading trace… ${formatBytes(loaded)}`);
          }
        },
      );
      if (cancelled) return;

      pendingBufferRef.current = {
        buffer,
        title: fileName,
        fileName,
        targetOrigin: uiOrigin,
      };
      setStage("posting");
      setProgressText("Starting Perfetto UI and transferring trace…");
      setIframeSrc(resolvedUiUrl);
      setIframeKey((k) => k + 1);
    };

    void run().catch((err) => {
      if (cancelled || (err instanceof DOMException && err.name === "AbortError")) return;
      setStage("error");
      setErrorMessage(err instanceof Error ? err.message : String(err));
    });

    return () => {
      cancelled = true;
      abortController.abort();
      releaseActiveSession();
    };
  }, [
    allowOversizedWasm,
    committedAsset,
    fileName,
    getOwnerWindow,
    preferredMode,
    props.absolutePath,
    releaseActiveSession,
    reloadNonce,
  ]);

  // Phase 2 RPC credential handshake: deliver { sessionId, token } over postMessage to the
  // exact UI origin (never in URL/query/location.href). Supports both embedded iframe and popout window.
  useEffect(() => {
    if (activeMode !== "rpc" || stage !== "ready" || !iframeSrc) return;
    const ownerWin = getOwnerWindow();

    const onMessage = (event: MessageEvent) => {
      const session = activeSessionRef.current;
      if (!session) return;
      if (event.origin !== session.uiOrigin) return;
      const frameWindow = iframeRef.current?.contentWindow;
      const isOurIframe =
        frameWindow !== null && frameWindow !== undefined && event.source === frameWindow;
      const isDetachedTab =
        session.detachedToTab && event.source !== null && event.source !== ownerWin;
      if (!isOurIframe && !isDetachedTab) return;
      if (
        typeof event.data !== "object" ||
        event.data === null ||
        (event.data as { t3PerfettoAwaitingInit?: unknown }).t3PerfettoAwaitingInit !== true
      ) {
        return;
      }
      postMessageFromOwner(
        ownerWin,
        event.source as Window,
        {
          t3PerfettoInit: {
            sessionId: session.sessionId,
            token: session.token,
          },
        },
        session.uiOrigin,
      );
    };

    ownerWin.addEventListener("message", onMessage);
    return () => {
      ownerWin.removeEventListener("message", onMessage);
    };
  }, [activeMode, getOwnerWindow, iframeKey, iframeSrc, stage]);

  // Phase 1 PING/PONG postMessage handshake once the WASM iframe mounts (supports popout windows).
  useEffect(() => {
    if (stage !== "posting" || !iframeSrc) return;
    const pending = pendingBufferRef.current;
    if (!pending) return;

    const ownerWin = getOwnerWindow();
    let transferred = false;
    let pingTimer: number | null = null;
    const timeoutTimer = ownerWin.setTimeout(() => {
      if (!transferred) {
        setStage("error");
        setErrorMessage("Timed out waiting for Perfetto UI handshake (PONG).");
      }
    }, PERFETTO_HANDSHAKE_TIMEOUT_MS);

    const onMessage = (event: MessageEvent) => {
      const frameWindow = iframeRef.current?.contentWindow;
      if (!frameWindow || event.source !== frameWindow) return;
      if (event.origin !== pending.targetOrigin) return;
      if (event.data !== "PONG" || transferred) return;
      transferred = true;
      if (pingTimer !== null) ownerWin.clearInterval(pingTimer);
      ownerWin.clearTimeout(timeoutTimer);

      const payload = pendingBufferRef.current;
      pendingBufferRef.current = null;
      if (!payload) return;

      try {
        postMessageFromOwner(
          ownerWin,
          frameWindow,
          {
            perfetto: {
              buffer: payload.buffer,
              title: payload.title,
              fileName: payload.fileName,
            },
          },
          payload.targetOrigin,
          [payload.buffer],
        );
        setStage("ready");
      } catch (err) {
        setStage("error");
        setErrorMessage(
          err instanceof Error ? err.message : "Failed to transfer trace buffer to Perfetto UI.",
        );
      }
    };

    ownerWin.addEventListener("message", onMessage);
    pingTimer = ownerWin.setInterval(() => {
      if (transferred) return;
      const frameWindow = iframeRef.current?.contentWindow;
      if (!frameWindow) return;
      try {
        postMessageFromOwner(ownerWin, frameWindow, "PING", pending.targetOrigin);
      } catch {
        // Iframe may still be navigating.
      }
    }, PERFETTO_HANDSHAKE_POLL_MS);

    return () => {
      ownerWin.removeEventListener("message", onMessage);
      if (pingTimer !== null) ownerWin.clearInterval(pingTimer);
      ownerWin.clearTimeout(timeoutTimer);
    };
  }, [getOwnerWindow, iframeKey, iframeSrc, stage]);

  const handleRetry = () => {
    void refreshAssetUrl()
      .catch(() => undefined)
      .finally(() => setReloadNonce((n) => n + 1));
  };

  const handleToggleMode = () => {
    const next: ResolvedPerfettoMode = activeMode === "rpc" ? "wasm" : "rpc";
    setAllowOversizedWasm(next === "wasm");
    setPreferredMode(next);
  };

  const handleOpenNewTab = () => {
    if (!iframeSrc) return;
    const ownerWin = getOwnerWindow();
    if (activeMode === "rpc" && activeSessionRef.current) {
      // Keep the backend trace_processor_shell alive for the new tab; idle reaper cleans it up.
      // Open without `noopener` so the new tab can request credentials from `window.opener`
      // via same-origin postMessage without ever putting tokens into the URL.
      activeSessionRef.current.detachedToTab = true;
      ownerWin.open(iframeSrc, "_blank");
      return;
    }
    ownerWin.open(iframeSrc, "_blank", "noopener,noreferrer");
  };

  if (assetUrl._tag === "Failure" && committedAsset === null) {
    return (
      <FileSurfaceFailure
        message="Unable to authorize trace file for Perfetto preview."
        onRetry={handleRetry}
      />
    );
  }

  if (committedAsset === null) {
    return <FileSurfaceLoading />;
  }

  return (
    <div ref={containerRef} className="flex min-h-0 flex-1 flex-col overflow-hidden bg-background">
      <div className="flex h-8 shrink-0 items-center justify-between gap-2 border-b bg-muted/30 px-2.5 text-xs">
        <div className="flex min-w-0 items-center gap-2">
          <span className="inline-flex items-center gap-1 rounded bg-primary/10 px-1.5 py-0.5 font-medium text-primary">
            {activeMode === "rpc" ? (
              <>
                <CpuIcon className="size-3" />
                <span>Perfetto Server RPC</span>
              </>
            ) : (
              <>
                <ActivityIcon className="size-3" />
                <span>Perfetto Browser WASM</span>
              </>
            )}
          </span>
          {sizeBytes !== null && sizeBytes > 0 ? (
            <span className="text-muted-foreground tabular-nums">{formatBytes(sizeBytes)}</span>
          ) : null}
          {fallbackNotice ? (
            <span className="truncate text-muted-foreground" title={fallbackNotice}>
              {fallbackNotice}
            </span>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {rpcAvailable ? (
            <FileSurfaceAction
              label={
                activeMode === "rpc"
                  ? "Switch to Browser WASM engine"
                  : "Switch to Server Trace Processor (large traces)"
              }
              onPress={handleToggleMode}
            >
              {activeMode === "rpc" ? (
                <Globe2 className="size-3.5" />
              ) : (
                <CpuIcon className="size-3.5" />
              )}
            </FileSurfaceAction>
          ) : null}
          {activeMode === "rpc" && iframeSrc && stage === "ready" ? (
            <FileSurfaceAction label="Open Perfetto in new tab" onPress={handleOpenNewTab}>
              <ExternalLinkIcon className="size-3.5" />
            </FileSurfaceAction>
          ) : null}
          <FileSurfaceAction label="Reload trace" onPress={handleRetry}>
            <RefreshCwIcon className="size-3.5" />
          </FileSurfaceAction>
        </div>
      </div>

      <div className="relative flex min-h-0 flex-1 overflow-hidden">
        {stage === "error" ? (
          <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-6 text-center text-xs">
            <p className="max-w-xl whitespace-pre-wrap break-words text-destructive">
              {errorMessage ?? "Unable to load trace in Perfetto."}
            </p>
            <div className="flex items-center gap-2">
              <button
                type="button"
                className="rounded border px-2.5 py-1 text-xs font-medium hover:bg-accent"
                onClick={handleRetry}
              >
                Retry
              </button>
              {rpcAvailable ? (
                <button
                  type="button"
                  className="rounded border px-2.5 py-1 text-xs font-medium hover:bg-accent"
                  onClick={handleToggleMode}
                >
                  {activeMode === "rpc" ? "Try Browser WASM" : "Try Server RPC"}
                </button>
              ) : rpcUnavailableForLargeFile ? (
                <button
                  type="button"
                  className="rounded border px-2.5 py-1 text-xs font-medium hover:bg-accent"
                  onClick={() => {
                    setAllowOversizedWasm(true);
                    setPreferredMode("wasm");
                  }}
                >
                  Force Browser WASM anyway
                </button>
              ) : null}
            </div>
          </div>
        ) : null}

        {iframeSrc && stage !== "error" ? (
          <iframe
            key={iframeKey}
            ref={iframeRef}
            src={iframeSrc}
            title={`Perfetto: ${fileName}`}
            className="h-full w-full flex-1 border-0 bg-[#2c3e50]"
            allow="clipboard-read; clipboard-write"
          />
        ) : null}

        {stage !== "ready" && stage !== "error" ? (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-2.5 bg-background/90 px-6 text-center text-xs text-muted-foreground">
            <Spinner size="lg" />
            <p>{progressText}</p>
          </div>
        ) : null}
      </div>
    </div>
  );
}

export default PerfettoTracePreview;
