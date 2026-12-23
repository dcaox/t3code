import * as Fs from "node:fs";
import type * as NodeNet from "node:net";
import * as Path from "node:path";

import * as NodeHttpServerRequest from "@effect/platform-node/NodeHttpServerRequest";
import * as NodeSocket from "@effect/platform-node/NodeSocket";
import { PERFETTO_ROUTE_PREFIX, shouldPreferServerTraceProcessor } from "@t3tools/shared/perfetto";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import {
  HttpClient,
  HttpClientRequest,
  HttpMethod,
  HttpRouter,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";
import * as Socket from "effect/socket/Socket";

import { ASSET_ROUTE_PREFIX, resolveAsset } from "../assets/AssetAccess.ts";
import { openMediaFile } from "../assets/MediaFile.ts";
import { requestUrl } from "../requestUrl.ts";
import * as PerfettoManager from "./PerfettoManager.ts";

const PERFETTO_PUBLIC_UI_ORIGIN = "https://ui.perfetto.dev";
const PERFETTO_TRUSTED_ORIGIN = "https://ui.perfetto.dev";
const REDACTED_ROUTE_OPTIONS = { redactedParams: ["*"] };

const MAX_SESSION_CREATE_BODY_BYTES = 16 * 1024;
const MAX_RPC_REQUEST_BODY_BYTES = 64 * 1024 * 1024;
const WS_SEND_HIGH_WATER_BYTES = 1024 * 1024;

// Strict CSP on local hosted Perfetto UI: blocks external Google Analytics / Tag Manager scripts
// and remote tracking beacons while allowing local bundles, WASM workers, and same-origin RPC.
const PERFETTO_UI_CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'",
  "worker-src 'self' blob:",
  "connect-src 'self' blob: data:",
  "img-src 'self' data: blob:",
  "style-src 'self' 'unsafe-inline'",
  "font-src 'self' data:",
  "object-src 'none'",
].join("; ");

const CreatePerfettoSessionBody = Schema.Struct({
  assetPath: Schema.String,
  preferredMode: Schema.optionalKey(Schema.Literals(["auto", "wasm", "rpc"])),
});
const decodeCreateBody = Schema.decodeUnknownOption(CreatePerfettoSessionBody);

const ALLOWED_RPC_HTTP_PATHS = new Set([
  "/status",
  "/rpc",
  "/parse",
  "/notify_eof",
  "/query",
  "/compute_metric",
  "/enable_metatrace",
  "/disable_and_read_metatrace",
  "/restore_initial_tables",
]);

// Explicit allowlist of request headers forwarded to trace_processor_shell;
// Origin is ALWAYS overridden to PERFETTO_TRUSTED_ORIGIN and Referer is never forwarded.
const ALLOWED_RPC_REQUEST_HEADERS = new Set(["content-type", "accept"]);

const DROPPED_RESPONSE_HEADERS = new Set([
  "content-encoding",
  "transfer-encoding",
  "connection",
  "set-cookie",
  "clear-site-data",
  "access-control-allow-origin",
  "access-control-allow-methods",
  "access-control-allow-headers",
  "access-control-allow-credentials",
]);

const STATIC_MIME_TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".wasm": "application/wasm",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
  ".map": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
};

const upstreamWebSocketConstructor = Layer.effect(
  Socket.WebSocketConstructor,
  Effect.gen(function* () {
    const make = yield* Socket.WebSocketConstructor;
    return (url, options) => {
      const socket = make(url, options);
      socket.addEventListener("error", () => undefined);
      return socket;
    };
  }),
).pipe(Layer.provide(NodeSocket.layerWebSocketConstructor));

/**
 * Injected into Perfetto's index.html before frontend_bundle.js executes.
 * - Disables Service Worker registration on subpaths.
 * - Blocks external Google Analytics / Tag Manager beacons defensively (in addition to HTTP CSP).
 * - In WASM mode (?t3_mode=wasm): fast-fails 127.0.0.1:9001 probes so local host ports are not hijacked.
 * - In RPC mode (?t3_mode=rpc): receives { sessionId, token } ONLY via postMessage handshake from
 *   window.parent / window.opener (never in URL/query/location.href), rewrites 127.0.0.1:9001
 *   fetch/WebSocket to same-origin /api/perfetto/rpc/<session>/<token>, and auto-confirms the
 *   preloaded trace prompt once.
 */
export function buildPerfettoUiShimScript(): string {
  return `<script>
(function () {
  'use strict';
  try {
    if (navigator.serviceWorker && typeof navigator.serviceWorker.register === 'function') {
      navigator.serviceWorker.register = function () {
        return Promise.resolve({ unregister: function () { return Promise.resolve(true); } });
      };
    }
  } catch (_) {}

  var TELEMETRY_RE = /^https?:\\/\\/(?:www\\.)?(?:googletagmanager\\.com|google-analytics\\.com|analytics\\.google\\.com|ssl\\.google-analytics\\.com)(?:\\/|$)/i;
  try {
    if (typeof navigator.sendBeacon === 'function') {
      var origBeacon = navigator.sendBeacon.bind(navigator);
      navigator.sendBeacon = function (url, data) {
        if (TELEMETRY_RE.test(String(url))) return true;
        return origBeacon(url, data);
      };
    }
  } catch (_) {}

  var params = new URLSearchParams(window.location.search);
  var t3Mode = params.get('t3_mode') || 'wasm';
  var RPC_HTTP_RE = /^https?:\\/\\/(?:127\\.0\\.0\\.1|localhost):9001(\\/.*)?$/i;
  var RPC_WS_RE = /^wss?:\\/\\/(?:127\\.0\\.0\\.1|localhost):9001(\\/.*)?$/i;
  var RPC_PREFIX = ${JSON.stringify(`${PERFETTO_ROUTE_PREFIX}/rpc/`)};
  var origFetch = window.fetch.bind(window);

  if (t3Mode === 'rpc') {
    var creds = null;
    var resolveCreds = null;
    var credsPromise = new Promise(function (resolve) { resolveCreds = resolve; });

    function makeRpcPathBase(c) {
      return RPC_PREFIX + encodeURIComponent(c.sessionId) + '/' + encodeURIComponent(c.token);
    }

    var onInitMessage = function (event) {
      var fromHost =
        (window.parent && window.parent !== window && event.source === window.parent) ||
        (window.opener && event.source === window.opener);
      if (!fromHost) return;
      if (!event.data || typeof event.data !== 'object' || !event.data.t3PerfettoInit) return;
      var init = event.data.t3PerfettoInit;
      if (typeof init.sessionId !== 'string' || typeof init.token !== 'string') return;
      if (!init.sessionId || !init.token || creds !== null) return;
      creds = { sessionId: init.sessionId, token: init.token };
      window.removeEventListener('message', onInitMessage);
      if (resolveCreds) resolveCreds(creds);
    };
    window.addEventListener('message', onInitMessage);

    var requestInitFromHost = function () {
      if (creds !== null) return;
      try {
        if (window.parent && window.parent !== window) {
          window.parent.postMessage({ t3PerfettoAwaitingInit: true }, '*');
        } else if (window.opener) {
          window.opener.postMessage({ t3PerfettoAwaitingInit: true }, '*');
        }
      } catch (_) {}
    };
    requestInitFromHost();
    var initPoll = setInterval(function () {
      if (creds !== null) {
        clearInterval(initPoll);
        return;
      }
      requestInitFromHost();
    }, 100);
    setTimeout(function () { clearInterval(initPoll); }, 15000);

    window.fetch = function (input, init) {
      var rawUrl = typeof input === 'string' ? input : (input instanceof URL ? input.href : (input && input.url ? input.url : ''));
      if (TELEMETRY_RE.test(rawUrl)) {
        return Promise.resolve(new Response('', { status: 204 }));
      }
      var match = RPC_HTTP_RE.exec(rawUrl);
      if (match) {
        var suffix = match[1] || '/';
        return credsPromise.then(function (c) {
          var nextUrl = window.location.origin + makeRpcPathBase(c) + suffix;
          if (typeof input === 'string' || input instanceof URL) {
            return origFetch(nextUrl, init);
          }
          return origFetch(new Request(nextUrl, input), init);
        });
      }
      return origFetch(input, init);
    };

    var OrigWebSocket = window.WebSocket;
    var wsProto = window.location.protocol === 'https:' ? 'wss://' : 'ws://';
    function PatchedWebSocket(url, protocols) {
      var rawUrl = typeof url === 'string' ? url : String(url);
      var match = RPC_WS_RE.exec(rawUrl);
      var nextUrl = url;
      if (match) {
        if (!creds) {
          throw new Error('Perfetto RPC credentials have not been initialized');
        }
        nextUrl = wsProto + window.location.host + makeRpcPathBase(creds) + (match[1] || '/');
      }
      return protocols !== undefined
        ? new OrigWebSocket(nextUrl, protocols)
        : new OrigWebSocket(nextUrl);
    }
    PatchedWebSocket.prototype = OrigWebSocket.prototype;
    PatchedWebSocket.CONNECTING = OrigWebSocket.CONNECTING;
    PatchedWebSocket.OPEN = OrigWebSocket.OPEN;
    PatchedWebSocket.CLOSING = OrigWebSocket.CLOSING;
    PatchedWebSocket.CLOSED = OrigWebSocket.CLOSED;
    window.WebSocket = PatchedWebSocket;

    // Auto-confirm the preloaded trace dialog once so users do not need an extra click.
    var autoConfirmed = false;
    var tryConfirm = function () {
      if (autoConfirmed) return true;
      var buttons = document.querySelectorAll('button');
      for (var i = 0; i < buttons.length; i++) {
        var text = (buttons[i].textContent || '').trim();
        if (text === 'YES, use loaded trace') {
          autoConfirmed = true;
          buttons[i].click();
          return true;
        }
      }
      return false;
    };
    if (typeof MutationObserver === 'function') {
      var observer = new MutationObserver(function () {
        if (tryConfirm()) observer.disconnect();
      });
      observer.observe(document.documentElement, { childList: true, subtree: true });
      setTimeout(function () { observer.disconnect(); }, 20000);
    }
  } else {
    window.fetch = function (input, init) {
      var rawUrl = typeof input === 'string' ? input : (input instanceof URL ? input.href : (input && input.url ? input.url : ''));
      if (TELEMETRY_RE.test(rawUrl)) {
        return Promise.resolve(new Response('', { status: 204 }));
      }
      if (RPC_HTTP_RE.test(rawUrl)) {
        return Promise.reject(new TypeError('Perfetto local RPC disabled in browser WASM mode'));
      }
      return origFetch(input, init);
    };
  }
})();
</script>`;
}

export function injectPerfettoShimIntoHtml(html: string): string {
  const shim = buildPerfettoUiShimScript();
  const headOpenIndex = html.search(/<head[^>]*>/i);
  if (headOpenIndex !== -1) {
    const headTagEnd = html.indexOf(">", headOpenIndex);
    if (headTagEnd !== -1) {
      return `${html.slice(0, headTagEnd + 1)}\n${shim}\n${html.slice(headTagEnd + 1)}`;
    }
  }
  return `${shim}\n${html}`;
}

function parseAssetRouteParts(
  assetPathInput: string,
): { token: string; relativePath: string } | null {
  let pathname = assetPathInput.trim();
  if (pathname.startsWith("http://") || pathname.startsWith("https://")) {
    try {
      pathname = new URL(pathname).pathname;
    } catch {
      return null;
    }
  } else {
    const queryIdx = pathname.indexOf("?");
    if (queryIdx !== -1) pathname = pathname.slice(0, queryIdx);
  }
  const prefix = `${ASSET_ROUTE_PREFIX}/`;
  if (!pathname.startsWith(prefix)) return null;
  const suffix = pathname.slice(prefix.length);
  const separatorIndex = suffix.indexOf("/");
  if (separatorIndex <= 0) return null;
  const token = suffix.slice(0, separatorIndex);
  const relativePath = suffix.slice(separatorIndex + 1);
  if (!token || !relativePath) return null;
  return { token, relativePath };
}

function resolveStaticUiFile(uiRoot: string, relativePath: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(relativePath);
  } catch {
    return null;
  }
  if (decoded.includes("\0")) return null;
  const normalized = decoded.replace(/^\/+/, "") || "index.html";
  const resolved = Path.resolve(uiRoot, normalized);
  if (resolved !== uiRoot && !resolved.startsWith(`${uiRoot}${Path.sep}`)) {
    return null;
  }
  try {
    const real = Fs.realpathSync(resolved);
    if (real !== uiRoot && !real.startsWith(`${uiRoot}${Path.sep}`)) {
      return null;
    }
    const stat = Fs.statSync(real);
    if (!stat.isFile()) return null;
    return real;
  } catch {
    return null;
  }
}

function parseSessionCredentialsFromPath(
  pathname: string,
  prefix: string,
): { sessionId: string; token: string; rest: string } | null {
  if (!pathname.startsWith(prefix)) return null;
  const tail = pathname.slice(prefix.length);
  const parts = tail.split("/");
  if (parts.length < 2) return null;
  const sessionId = parts[0] ?? "";
  const token = parts[1] ?? "";
  if (!sessionId || !token) return null;
  const rest = `/${parts.slice(2).join("/")}`;
  return { sessionId, token, rest };
}

const readBoundedRequestBytes = Effect.fn("PerfettoHttp.readBoundedRequestBytes")(function* (
  request: HttpServerRequest.HttpServerRequest,
  maxBytes: number,
) {
  const declaredLen = request.headers["content-length"];
  if (declaredLen !== undefined) {
    const parsedLen = Number(declaredLen);
    if (Number.isFinite(parsedLen) && parsedLen > maxBytes) {
      return { _tag: "TooLarge" as const };
    }
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  const result = yield* Stream.runForEach(request.stream, (chunk) =>
    Effect.suspend(() => {
      total += chunk.byteLength;
      if (total > maxBytes) {
        return Effect.fail("TOO_LARGE" as const);
      }
      chunks.push(chunk);
      return Effect.void;
    }),
  ).pipe(
    Effect.as("ok" as const),
    Effect.catch((err) =>
      err === "TOO_LARGE" ? Effect.succeed("too_large" as const) : Effect.succeed("error" as const),
    ),
  );
  if (result === "too_large") return { _tag: "TooLarge" as const };
  if (result === "error") return { _tag: "ReadError" as const };
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { _tag: "Ok" as const, bytes: merged };
});

const makeCreateSessionHandler = (manager: PerfettoManager.PerfettoManager["Service"]) =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const bodyRead = yield* readBoundedRequestBytes(request, MAX_SESSION_CREATE_BODY_BYTES);
    if (bodyRead._tag === "TooLarge") {
      return HttpServerResponse.jsonUnsafe(
        { error: "Request body exceeds 16 KiB limit" },
        { status: 413, headers: { "cache-control": "no-store" } },
      );
    }
    if (bodyRead._tag === "ReadError") {
      return HttpServerResponse.jsonUnsafe(
        { error: "Failed to read request body" },
        { status: 400, headers: { "cache-control": "no-store" } },
      );
    }
    let rawBody: unknown = null;
    try {
      rawBody = JSON.parse(new TextDecoder().decode(bodyRead.bytes));
    } catch {
      return HttpServerResponse.jsonUnsafe({ error: "Invalid JSON body" }, { status: 400 });
    }
    const parsed = decodeCreateBody(rawBody);
    if (Option.isNone(parsed)) {
      return HttpServerResponse.jsonUnsafe({ error: "Invalid request body" }, { status: 400 });
    }
    const assetParts = parseAssetRouteParts(parsed.value.assetPath);
    if (!assetParts) {
      return HttpServerResponse.jsonUnsafe({ error: "Invalid assetPath" }, { status: 400 });
    }

    const capabilities = manager.getCapabilities();
    const localUiAvailable = capabilities.uiDir !== null;
    const rpcAvailable = capabilities.traceProcessorBin !== null && localUiAvailable;
    const preferredMode = parsed.value.preferredMode ?? "auto";

    // Keep the kernel-validated file descriptor alive across session creation (spawn inherits dup),
    // eliminating TOCTOU path replacement between resolveAsset verification and trace_processor_shell open.
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const asset = yield* resolveAsset(assetParts.token, assetParts.relativePath);
        if (!asset || asset.kind !== "file") {
          return HttpServerResponse.jsonUnsafe(
            { error: "Trace file asset could not be authorized or found" },
            { status: 404, headers: { "cache-control": "no-store" } },
          );
        }

        const openFile =
          asset.file ?? (yield* openMediaFile(asset.path).pipe(Effect.orElseSucceed(() => null)));
        if (!openFile) {
          return HttpServerResponse.jsonUnsafe(
            { error: "Trace file could not be opened safely" },
            { status: 404, headers: { "cache-control": "no-store" } },
          );
        }

        const sizeBytes = Number(openFile.info.size);
        const fileName = asset.fileName ?? Path.basename(asset.path);
        const exceedsWasmLimit = shouldPreferServerTraceProcessor(asset.path, sizeBytes);
        const wantsRpc = preferredMode === "rpc" || (preferredMode === "auto" && exceedsWasmLimit);

        if (wantsRpc && !rpcAvailable) {
          if (preferredMode === "rpc" || exceedsWasmLimit) {
            return HttpServerResponse.jsonUnsafe(
              {
                mode: "unavailable",
                status: "error",
                uiUrl: localUiAvailable
                  ? `${PERFETTO_ROUTE_PREFIX}/ui/?t3_mode=wasm`
                  : PERFETTO_PUBLIC_UI_ORIGIN,
                sizeBytes,
                fileName,
                rpcAvailable: false,
                localUiAvailable,
                error:
                  "Trace exceeds browser WASM safety limit and server trace_processor_shell or local Perfetto UI is not installed on this host.",
              },
              { status: 200, headers: { "cache-control": "no-store" } },
            );
          }
        }

        if (!wantsRpc || !rpcAvailable) {
          const uiUrl = localUiAvailable
            ? `${PERFETTO_ROUTE_PREFIX}/ui/?t3_mode=wasm`
            : PERFETTO_PUBLIC_UI_ORIGIN;
          return HttpServerResponse.jsonUnsafe(
            {
              mode: "wasm",
              status: "ready",
              uiUrl,
              sizeBytes,
              fileName,
              rpcAvailable,
              localUiAvailable,
            },
            { status: 200, headers: { "cache-control": "no-store" } },
          );
        }

        const session = yield* manager
          .createSession({
            filePath: asset.path,
            fileName,
            sizeBytes,
            validatedFd: openFile.handle.fd,
          })
          .pipe(
            Effect.catch((error) =>
              Effect.succeed({
                error: error.message,
              } as const),
            ),
          );

        if ("error" in session && !("sessionId" in session)) {
          return HttpServerResponse.jsonUnsafe(
            { error: session.error },
            { status: 500, headers: { "cache-control": "no-store" } },
          );
        }

        // Never embed sessionId or token in uiUrl; delivered strictly via postMessage handshake.
        const uiUrl = `${PERFETTO_ROUTE_PREFIX}/ui/?t3_mode=rpc`;

        return HttpServerResponse.jsonUnsafe(
          {
            mode: "rpc",
            sessionId: session.sessionId,
            token: session.token,
            status: session.status,
            uiUrl,
            sizeBytes: session.sizeBytes,
            fileName: session.fileName,
            rpcAvailable: true,
            localUiAvailable: true,
            ...(session.error !== undefined ? { error: session.error } : {}),
            ...(session.stderrTail !== undefined ? { stderrTail: session.stderrTail } : {}),
          },
          { status: 200, headers: { "cache-control": "no-store" } },
        );
      }),
    );
  });

const makeSessionControlHandler = (manager: PerfettoManager.PerfettoManager["Service"]) =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const url = requestUrl(request);
    if (Option.isNone(url)) {
      return HttpServerResponse.text("Bad Request", { status: 400 });
    }
    const parsed = parseSessionCredentialsFromPath(
      url.value.pathname,
      `${PERFETTO_ROUTE_PREFIX}/sessions/`,
    );
    if (!parsed) {
      return HttpServerResponse.text("Not Found", { status: 404 });
    }

    if (request.method === "GET" && parsed.rest === "/status") {
      const session = manager.touchSession(parsed.sessionId, parsed.token);
      if (!session) {
        return HttpServerResponse.jsonUnsafe(
          { status: "closed", error: "Session not found" },
          { status: 404, headers: { "cache-control": "no-store" } },
        );
      }
      return HttpServerResponse.jsonUnsafe(
        {
          status: session.status,
          elapsedMs: Date.now() - session.createdAt,
          ...(session.error !== undefined ? { error: session.error } : {}),
          ...(session.stderrTail !== undefined ? { stderrTail: session.stderrTail } : {}),
        },
        { status: 200, headers: { "cache-control": "no-store" } },
      );
    }

    if (request.method === "POST" && parsed.rest === "/close") {
      const closed = manager.closeSession(parsed.sessionId, parsed.token);
      return HttpServerResponse.jsonUnsafe(
        { closed },
        { status: closed ? 200 : 404, headers: { "cache-control": "no-store" } },
      );
    }

    return HttpServerResponse.text("Not Found", { status: 404 });
  });

const makeUiStaticHandler = (manager: PerfettoManager.PerfettoManager["Service"]) =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const url = requestUrl(request);
    if (Option.isNone(url)) {
      return HttpServerResponse.text("Bad Request", { status: 400 });
    }
    const { uiDir } = manager.getCapabilities();
    if (!uiDir) {
      return HttpServerResponse.text("Local Perfetto UI is not installed on this host.", {
        status: 404,
        headers: { "cache-control": "no-store" },
      });
    }

    const base = `${PERFETTO_ROUTE_PREFIX}/ui`;
    const pathname = url.value.pathname;
    if (pathname === base) {
      const query = url.value.search;
      return HttpServerResponse.empty({
        status: 302,
        headers: { location: `${base}/${query}` },
      });
    }

    const relativePath = pathname.startsWith(`${base}/`) ? pathname.slice(base.length + 1) : "";
    const filePath = resolveStaticUiFile(uiDir, relativePath);
    if (!filePath) {
      return HttpServerResponse.text("Not Found", { status: 404 });
    }

    const ext = Path.extname(filePath).toLowerCase();
    const contentType = STATIC_MIME_TYPES[ext] ?? "application/octet-stream";

    if (Path.basename(filePath) === "index.html" && Path.dirname(filePath) === uiDir) {
      const rawHtml = yield* Effect.try(() => Fs.readFileSync(filePath, "utf8")).pipe(
        Effect.orElseSucceed(() => null),
      );
      if (rawHtml === null) {
        return HttpServerResponse.text("Failed to read Perfetto UI index.html", { status: 500 });
      }
      const patchedHtml = injectPerfettoShimIntoHtml(rawHtml);
      return HttpServerResponse.text(patchedHtml, {
        status: 200,
        contentType,
        headers: {
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
          "referrer-policy": "no-referrer",
          "content-security-policy": PERFETTO_UI_CONTENT_SECURITY_POLICY,
        },
      });
    }

    const bytes = yield* Effect.try(() => Fs.readFileSync(filePath)).pipe(
      Effect.orElseSucceed(() => null),
    );
    if (bytes === null) {
      return HttpServerResponse.text("Failed to read Perfetto UI asset", { status: 500 });
    }

    const isVersionedAsset = /^v\d+\./.test(relativePath);
    return HttpServerResponse.uint8Array(bytes, {
      status: 200,
      contentType,
      headers: {
        "cache-control": isVersionedAsset
          ? "public, max-age=31536000, immutable"
          : "private, max-age=300",
        "x-content-type-options": "nosniff",
        "referrer-policy": "no-referrer",
      },
    });
  });

// Backpressure on the upgraded client TCP socket (same mechanism as PreviewTunnel.ts)
// so large trace query results do not queue unboundedly in memory over slow links.
const drained = (connection: NodeNet.Socket) =>
  Effect.callback<void>((resume) => {
    if (connection.writableLength <= WS_SEND_HIGH_WATER_BYTES || connection.destroyed) {
      return resume(Effect.void);
    }
    const stopWaiting = () => connection.off("drain", done).off("close", done);
    const done = () => {
      stopWaiting();
      resume(Effect.void);
    };
    connection.on("drain", done).on("close", done);
    return Effect.sync(stopWaiting);
  });

const pumpFrames = Effect.fnUntraced(function* (
  source: Socket.Socket,
  sink: Socket.Writer,
  onActivity: () => void,
  backpressure: Effect.Effect<void> = Effect.void,
) {
  const { pull } = yield* source.reader;
  while (true) {
    const chunk = yield* pull;
    onActivity();
    yield* sink.writeAll(chunk);
    yield* backpressure;
  }
});

const makeRpcProxyHandler = (manager: PerfettoManager.PerfettoManager["Service"]) =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const url = requestUrl(request);
    if (Option.isNone(url)) {
      return HttpServerResponse.text("Bad Request", { status: 400 });
    }
    const parsed = parseSessionCredentialsFromPath(
      url.value.pathname,
      `${PERFETTO_ROUTE_PREFIX}/rpc/`,
    );
    if (!parsed) {
      return HttpServerResponse.text("Not Found", { status: 404 });
    }

    const session = manager.touchSession(parsed.sessionId, parsed.token);
    if (!session) {
      return HttpServerResponse.text("Perfetto session not found or unauthorized", { status: 404 });
    }
    if (session.status !== "ready") {
      return HttpServerResponse.text(`Perfetto session is ${session.status}`, { status: 503 });
    }

    const isUpgrade = request.headers.upgrade?.toLowerCase() === "websocket";
    if (isUpgrade) {
      if (parsed.rest !== "/websocket") {
        return HttpServerResponse.text("Not Found", { status: 404 });
      }
      const transport = NodeHttpServerRequest.toIncomingMessage(request).socket;
      const upstreamUrl = `ws://127.0.0.1:${session.port}/websocket`;
      const upstream = yield* Socket.makeWebSocket(upstreamUrl, {
        openTimeout: "10 seconds",
        headers: { origin: PERFETTO_TRUSTED_ORIGIN },
      }).pipe(
        Effect.provide(upstreamWebSocketConstructor),
        Effect.catch(() => Effect.succeed(null)),
      );
      if (!upstream) {
        return HttpServerResponse.text("Perfetto trace_processor websocket unavailable", {
          status: 502,
          headers: { "cache-control": "no-store" },
        });
      }
      const client = yield* request.upgrade;

      let lastTouchAt = Date.now();
      const touchThrottled = () => {
        const now = Date.now();
        if (now - lastTouchAt > 10_000) {
          lastTouchAt = now;
          manager.touchSession(parsed.sessionId, parsed.token);
        }
      };

      yield* Effect.scoped(
        Effect.gen(function* () {
          const writeToClient = yield* client.writer;
          const writeToUpstream = yield* upstream.writer;
          return yield* Effect.raceFirst(
            pumpFrames(upstream, writeToClient, touchThrottled, drained(transport)),
            pumpFrames(client, writeToUpstream, touchThrottled),
          );
        }),
      ).pipe(
        Effect.onInterrupt(() => Effect.sync(() => transport.destroy())),
        Effect.ignoreCause,
      );
      return HttpServerResponse.empty();
    }

    if (!ALLOWED_RPC_HTTP_PATHS.has(parsed.rest)) {
      return HttpServerResponse.text("Not Found", { status: 404 });
    }

    const method = request.method;
    if (!HttpMethod.isHttpMethod(method)) {
      return HttpServerResponse.text("Method Not Allowed", { status: 405 });
    }

    // Allowlist headers and always enforce trusted Origin LAST so browser Origin/Referer cannot leak or override.
    const forwardHeaders: Record<string, string> = {};
    for (const [name, value] of Object.entries(request.headers)) {
      const lower = name.toLowerCase();
      if (!ALLOWED_RPC_REQUEST_HEADERS.has(lower) || value === undefined) continue;
      forwardHeaders[lower] = value;
    }
    forwardHeaders.origin = PERFETTO_TRUSTED_ORIGIN;

    let bodyBytes: Uint8Array | undefined;
    if (method !== "GET" && method !== "HEAD") {
      const read = yield* readBoundedRequestBytes(request, MAX_RPC_REQUEST_BODY_BYTES);
      if (read._tag === "TooLarge") {
        return HttpServerResponse.text("RPC request body too large", {
          status: 413,
          headers: { "cache-control": "no-store" },
        });
      }
      if (read._tag === "ReadError") {
        return HttpServerResponse.text("Failed to read RPC request body", {
          status: 400,
          headers: { "cache-control": "no-store" },
        });
      }
      bodyBytes = read.bytes;
    }

    const upstreamUrl = `http://127.0.0.1:${session.port}${parsed.rest}${url.value.search}`;
    const httpClient = HttpClient.withScope(yield* HttpClient.HttpClient);
    const upstreamRequest = HttpClientRequest.make(method)(upstreamUrl).pipe(
      HttpClientRequest.setHeaders(forwardHeaders),
      bodyBytes === undefined
        ? (self) => self
        : HttpClientRequest.bodyUint8Array(
            bodyBytes,
            forwardHeaders["content-type"] ?? "application/octet-stream",
          ),
    );

    const upstreamResponse = yield* httpClient
      .execute(upstreamRequest)
      .pipe(Effect.catch(() => Effect.succeed(null)));
    if (!upstreamResponse) {
      return HttpServerResponse.text("Perfetto trace_processor upstream unavailable", {
        status: 502,
        headers: { "cache-control": "no-store" },
      });
    }

    const responseHeaders: Record<string, string> = {};
    for (const [name, value] of Object.entries(upstreamResponse.headers)) {
      if (DROPPED_RESPONSE_HEADERS.has(name.toLowerCase()) || value === undefined) continue;
      responseHeaders[name] = value;
    }
    responseHeaders["cache-control"] = "no-store, no-transform";
    responseHeaders["x-content-type-options"] = "nosniff";
    responseHeaders["content-security-policy"] = "default-src 'none'; sandbox";

    return HttpServerResponse.stream(upstreamResponse.stream, {
      status: upstreamResponse.status,
      headers: responseHeaders,
      ...(responseHeaders["content-type"] ? { contentType: responseHeaders["content-type"] } : {}),
    });
  });

export const routeLayer = Layer.unwrap(
  Effect.gen(function* () {
    const manager = yield* PerfettoManager.PerfettoManager;
    const createSessionHandler = makeCreateSessionHandler(manager);
    const sessionControlHandler = makeSessionControlHandler(manager);
    const uiStaticHandler = makeUiStaticHandler(manager);
    const rpcProxyHandler = makeRpcProxyHandler(manager);
    return Layer.mergeAll(
      HttpRouter.add("POST", `${PERFETTO_ROUTE_PREFIX}/sessions`, createSessionHandler),
      HttpRouter.add(
        "GET",
        `${PERFETTO_ROUTE_PREFIX}/sessions/*`,
        sessionControlHandler,
        REDACTED_ROUTE_OPTIONS,
      ),
      HttpRouter.add(
        "POST",
        `${PERFETTO_ROUTE_PREFIX}/sessions/*`,
        sessionControlHandler,
        REDACTED_ROUTE_OPTIONS,
      ),
      HttpRouter.add("GET", `${PERFETTO_ROUTE_PREFIX}/ui`, uiStaticHandler),
      HttpRouter.add("GET", `${PERFETTO_ROUTE_PREFIX}/ui/*`, uiStaticHandler),
      HttpRouter.add(
        "GET",
        `${PERFETTO_ROUTE_PREFIX}/rpc/*`,
        rpcProxyHandler,
        REDACTED_ROUTE_OPTIONS,
      ),
      HttpRouter.add(
        "POST",
        `${PERFETTO_ROUTE_PREFIX}/rpc/*`,
        rpcProxyHandler,
        REDACTED_ROUTE_OPTIONS,
      ),
    );
  }),
);
