import * as Fs from "node:fs";
import * as NodeHttp from "node:http";
import * as Os from "node:os";
import * as Path from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpRouter, HttpServer } from "effect/http";
import { afterEach, describe, expect, it } from "vitest";

import * as AssetAccess from "../assets/AssetAccess.ts";
import * as AssetSigner from "../assets/AssetSigner.ts";
import * as NativeAppIconResolver from "../assets/NativeAppIconResolver.ts";
import * as WorkspacePreviewRevisions from "../assets/WorkspacePreviewRevisions.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ProjectFaviconResolver from "../project/ProjectFaviconResolver.ts";
import * as T3ProjectFileLoader from "../project/T3ProjectFileLoader.ts";
import * as BuiltInDrivers from "../sourceControl/builtInDrivers.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as PerfettoHttp from "./PerfettoHttp.ts";
import * as PerfettoManager from "./PerfettoManager.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = Fs.mkdtempSync(Path.join(Os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    Fs.rmSync(dir, { recursive: true, force: true });
  }
});

function createMockTraceProcessorScript(dir: string): string {
  const scriptPath = Path.join(dir, "mock-trace-processor.mjs");
  Fs.writeFileSync(
    scriptPath,
    `#!/usr/bin/env node
import fs from "node:fs";
import http from "node:http";
import crypto from "node:crypto";

const args = process.argv.slice(2);
const portIdx = args.indexOf("--http-port");
const port = portIdx !== -1 ? Number(args[portIdx + 1]) : 9001;
const traceArg = args[args.length - 1] || "";
const traceContent = fs.readFileSync(traceArg, "utf8");

const server = http.createServer((req, res) => {
  if (req.headers.origin !== "https://ui.perfetto.dev") {
    res.writeHead(403, { "content-type": "text/plain" });
    res.end("Origin rejected: " + String(req.headers.origin));
    return;
  }
  if (req.headers.referer !== undefined) {
    res.writeHead(403, { "content-type": "text/plain" });
    res.end("Referer leaked: " + String(req.headers.referer));
    return;
  }
  if (req.url === "/status" && req.method === "POST") {
    const payload = Buffer.from("STATUS_OK:" + traceArg + "|CONTENT:" + traceContent, "utf8");
    res.writeHead(200, { "content-type": "application/octet-stream" });
    res.end(payload);
    return;
  }
  res.writeHead(404);
  res.end("Not Found");
});

server.on("upgrade", (req, socket) => {
  if (req.headers.origin !== "https://ui.perfetto.dev" || req.url !== "/websocket") {
    socket.write("HTTP/1.1 403 Forbidden\\r\\n\\r\\n");
    socket.destroy();
    return;
  }
  const key = req.headers["sec-websocket-key"];
  const accept = crypto
    .createHash("sha1")
    .update(String(key) + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")
    .digest("base64");
  socket.write(
    "HTTP/1.1 101 Switching Protocols\\r\\n" +
      "Upgrade: websocket\\r\\n" +
      "Connection: Upgrade\\r\\n" +
      "Sec-WebSocket-Accept: " + accept + "\\r\\n\\r\\n"
  );
  socket.on("data", (buf) => {
    if (buf.length < 6) return;
    const opcode = buf[0] & 0x0f;
    if (opcode === 0x8) {
      socket.end();
      return;
    }
    const masked = (buf[1] & 0x80) !== 0;
    const len = buf[1] & 0x7f;
    if (!masked || len >= 126 || buf.length < 6 + len) return;
    const mask = buf.subarray(2, 6);
    const data = Buffer.alloc(len);
    for (let i = 0; i < len; i++) data[i] = buf[6 + i] ^ mask[i % 4];
    const frame = Buffer.concat([Buffer.from([0x82, len]), data]);
    socket.write(frame);
  });
});

server.listen(port, "127.0.0.1");
process.on("SIGTERM", () => server.close(() => process.exit(0)));
`,
    { mode: 0o755 },
  );
  return scriptPath;
}

function createMockPerfettoUiDir(dir: string): string {
  const uiDir = Path.join(dir, "perfetto-ui");
  const verDir = Path.join(uiDir, "v60.0-test");
  Fs.mkdirSync(verDir, { recursive: true });
  Fs.writeFileSync(
    Path.join(uiDir, "index.html"),
    `<!doctype html><html><head><title>Perfetto UI</title></head><body>OK</body></html>`,
  );
  Fs.writeFileSync(
    Path.join(verDir, "trace_processor.wasm"),
    Buffer.from([0x00, 0x61, 0x73, 0x6d]),
  );
  return uiDir;
}

function makeTestServerLayer(options: {
  stateDir: string;
  traceProcessorBin?: string;
  uiDir?: string;
  maxConcurrentSessions?: number;
}) {
  const configLayer = ServerConfig.layerTest(options.stateDir, { prefix: "t3-perfetto-test-" });
  const deps = Layer.mergeAll(
    NodeHttpClient.layerUndici,
    Layer.succeed(HostProcess.HomeDirectory, Os.homedir()),
    AssetSigner.layer,
    WorkspacePaths.layer,
    WorkspacePreviewRevisions.layer,
    NativeAppIconResolver.layer,
    ProjectFaviconResolver.layer,
    Layer.succeed(BuiltInDrivers.SourceControlDrivers, BuiltInDrivers.fromInstances([])),
    PerfettoManager.layerWithConfig({
      ...(options.traceProcessorBin !== undefined
        ? { traceProcessorBin: options.traceProcessorBin }
        : {}),
      ...(options.uiDir !== undefined ? { uiDir: options.uiDir } : {}),
      ...(options.maxConcurrentSessions !== undefined
        ? { maxConcurrentSessions: options.maxConcurrentSessions }
        : {}),
      initialReadyWaitMs: 3_000,
    }),
  ).pipe(
    Layer.provideMerge(T3ProjectFileLoader.layer),
    Layer.provideMerge(ServerSecretStore.layer),
    Layer.provideMerge(WorkspacePaths.layer),
    Layer.provideMerge(configLayer),
    Layer.provideMerge(NodeCrypto.layer),
    Layer.provideMerge(NodeServices.layer),
  );

  return HttpRouter.serve(PerfettoHttp.routeLayer).pipe(
    Layer.provideMerge(NodeHttpServer.layer(NodeHttp.createServer, { host: "127.0.0.1", port: 0 })),
    Layer.provideMerge(deps),
  );
}

describe("PerfettoHttp & PerfettoManager", () => {
  it("injects postMessage credential handshake, telemetry blocker, and SW guard without URL tokens", () => {
    const html = "<!doctype html><html><head><title>Perfetto</title></head><body></body></html>";
    const patched = PerfettoHttp.injectPerfettoShimIntoHtml(html);
    expect(patched).toContain("t3PerfettoInit");
    expect(patched).toContain("t3PerfettoAwaitingInit");
    expect(patched).toContain("googletagmanager");
    expect(patched).toContain("/api/perfetto/rpc/");
    expect(patched).toContain("YES, use loaded trace");
    expect(patched).not.toContain("t3_token");
    expect(patched).not.toContain("t3_session");
    expect(patched.indexOf("<script>")).toBeGreaterThan(patched.indexOf("<head>"));
    expect(patched.indexOf("<script>")).toBeLessThan(patched.indexOf("<title>"));
  });

  it("enforces asset auth, body limit, strict CSP, Origin/Referer isolation, FD identity, concurrency cap, HTTP+WS proxy, and cleanup", async () => {
    const root = makeTempDir("t3-perfetto-test-");
    const stateDir = Path.join(root, "state");
    Fs.mkdirSync(stateDir, { recursive: true });
    const traceFile = Path.join(root, "sample.pt.trace.json");
    Fs.writeFileSync(traceFile, JSON.stringify({ traceEvents: [{ name: "validated-inode" }] }));
    const mockBin = createMockTraceProcessorScript(root);
    const uiDir = createMockPerfettoUiDir(root);

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const server = yield* HttpServer.HttpServer;
          const manager = yield* PerfettoManager.PerfettoManager;
          const address = server.address;
          if (typeof address === "string" || !("port" in address)) {
            throw new Error("Expected TCP address");
          }
          const baseUrl = `http://127.0.0.1:${address.port}`;
          const minted = yield* AssetAccess.issueAssetUrl({
            resource: {
              _tag: "media-file",
              threadId: "thread-1" as never,
              path: traceFile,
              disposition: "attachment",
            },
            workspaceRoot: root,
          });

          yield* Effect.promise(async () => {
            // 1. Oversized body (> 16 KiB) rejected with 413.
            const hugeRes = await fetch(`${baseUrl}/api/perfetto/sessions`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ assetPath: "x".repeat(20_000) }),
            });
            expect(hugeRes.status).toBe(413);

            // 2. Forged assetPath rejected with 404.
            const forgedRes = await fetch(`${baseUrl}/api/perfetto/sessions`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({
                assetPath: "/api/assets/forged.sig/etc/passwd",
                preferredMode: "rpc",
              }),
            });
            expect(forgedRes.status).toBe(404);

            // 3. Static UI sets strict CSP + Referrer-Policy: no-referrer, serves WASM, blocks traversal.
            const uiHtmlRes = await fetch(`${baseUrl}/api/perfetto/ui/?t3_mode=rpc`);
            expect(uiHtmlRes.status).toBe(200);
            expect(uiHtmlRes.headers.get("referrer-policy")).toBe("no-referrer");
            const csp = uiHtmlRes.headers.get("content-security-policy") ?? "";
            expect(csp).toContain("script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'");
            expect(csp).not.toContain("googletagmanager");
            expect(await uiHtmlRes.text()).toContain("t3PerfettoInit");

            const wasmRes = await fetch(
              `${baseUrl}/api/perfetto/ui/v60.0-test/trace_processor.wasm`,
            );
            expect(wasmRes.status).toBe(200);
            expect(wasmRes.headers.get("content-type")).toBe("application/wasm");

            const traversalRes = await fetch(
              `${baseUrl}/api/perfetto/ui/%2e%2e/sample.pt.trace.json`,
            );
            expect(traversalRes.status).toBe(404);

            // 4. RPC session response never embeds sessionId or token in uiUrl.
            const rpcRes = await fetch(`${baseUrl}/api/perfetto/sessions`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ assetPath: minted.relativeUrl, preferredMode: "rpc" }),
            });
            expect(rpcRes.status).toBe(200);
            const rpcJson = (await rpcRes.json()) as {
              mode: string;
              status: string;
              sessionId: string;
              token: string;
              uiUrl: string;
            };
            expect(rpcJson.mode).toBe("rpc");
            expect(rpcJson.status).toBe("ready");
            expect(rpcJson.uiUrl).toBe("/api/perfetto/ui/?t3_mode=rpc");
            expect(rpcJson.uiUrl).not.toContain(rpcJson.token);
            expect(rpcJson.uiUrl).not.toContain(rpcJson.sessionId);

            // 5. Hostile browser Origin + Referer headers are stripped/overridden before reaching upstream.
            const statusRes = await fetch(
              `${baseUrl}/api/perfetto/rpc/${rpcJson.sessionId}/${rpcJson.token}/status`,
              {
                method: "POST",
                headers: {
                  origin: "https://evil.example.test",
                  referer: "https://evil.example.test/secret?tok=1",
                },
              },
            );
            expect(statusRes.status).toBe(200);
            const statusText = await statusRes.text();
            expect(statusText).toContain("STATUS_OK:/dev/fd/3");
            expect(statusText).toContain("validated-inode");

            // 6. Wrong token rejected.
            const badTokRes = await fetch(
              `${baseUrl}/api/perfetto/rpc/${rpcJson.sessionId}/wrong-token/status`,
              { method: "POST" },
            );
            expect(badTokRes.status).toBe(404);

            // 7. Binary WebSocket proxy round-trip.
            const wsEcho = await new Promise<Buffer>((resolve, reject) => {
              const ws = new WebSocket(
                `ws://127.0.0.1:${address.port}/api/perfetto/rpc/${rpcJson.sessionId}/${rpcJson.token}/websocket`,
              );
              ws.binaryType = "arraybuffer";
              ws.addEventListener("error", () => reject(new Error("WebSocket error")), {
                once: true,
              });
              ws.addEventListener(
                "open",
                () => ws.send(new TextEncoder().encode("hello-perfetto-rpc")),
                { once: true },
              );
              ws.addEventListener(
                "message",
                (event) => {
                  ws.close();
                  resolve(
                    event.data instanceof ArrayBuffer
                      ? Buffer.from(event.data)
                      : Buffer.from(String(event.data)),
                  );
                },
                { once: true },
              );
            });
            expect(wsEcho.toString("utf8")).toBe("hello-perfetto-rpc");

            // 8. Concurrent creation respects maxConcurrentSessions=2 (evicts oldest cleanly).
            const [s2Res, s3Res] = await Promise.all([
              fetch(`${baseUrl}/api/perfetto/sessions`, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ assetPath: minted.relativeUrl, preferredMode: "rpc" }),
              }),
              fetch(`${baseUrl}/api/perfetto/sessions`, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ assetPath: minted.relativeUrl, preferredMode: "rpc" }),
              }),
            ]);
            expect(s2Res.status).toBe(200);
            expect(s3Res.status).toBe(200);
            expect(manager.activeSessionCount()).toBeLessThanOrEqual(2);

            const s2 = (await s2Res.json()) as { sessionId: string; token: string };
            const s3 = (await s3Res.json()) as { sessionId: string; token: string };

            // First session must have been evicted.
            const evictedRes = await fetch(
              `${baseUrl}/api/perfetto/rpc/${rpcJson.sessionId}/${rpcJson.token}/status`,
              { method: "POST" },
            );
            expect(evictedRes.status).toBe(404);

            // 9. File replacement invalidates the signed media-file asset (inode changed).
            Fs.unlinkSync(traceFile);
            Fs.writeFileSync(
              traceFile,
              JSON.stringify({ traceEvents: [{ name: "swapped-file" }] }),
            );
            const swappedRes = await fetch(`${baseUrl}/api/perfetto/sessions`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ assetPath: minted.relativeUrl, preferredMode: "rpc" }),
            });
            expect(swappedRes.status).toBe(404);

            // Close remaining sessions cleanly.
            await fetch(`${baseUrl}/api/perfetto/sessions/${s2.sessionId}/${s2.token}/close`, {
              method: "POST",
            });
            await fetch(`${baseUrl}/api/perfetto/sessions/${s3.sessionId}/${s3.token}/close`, {
              method: "POST",
            });
          });
        }).pipe(
          Effect.provide(
            makeTestServerLayer({
              stateDir,
              traceProcessorBin: mockBin,
              uiDir,
              maxConcurrentSessions: 2,
            }),
          ),
        ),
      ),
    );
  });

  const realBin = Path.join(
    Os.homedir(),
    ".local",
    "share",
    "perfetto",
    "bin",
    "trace_processor_shell",
  );
  const realUi = Path.join(Os.homedir(), ".local", "share", "perfetto", "ui");
  const realTrace =
    "/home/caodong.cao/caodong_work/repos/ali_infer/pdlrt/evidence/20261015-moesplit/trace_pdlrt_128k.json";
  const hasRealFixtures =
    Fs.existsSync(realBin) &&
    Fs.existsSync(Path.join(realUi, "index.html")) &&
    Fs.existsSync(realTrace);

  it.skipIf(!hasRealFixtures)(
    "loads a real 32.6 MB JSON trace via /dev/fd/3 and executes a real Perfetto RPC WebSocket request",
    { timeout: 30_000 },
    async () => {
      const root = makeTempDir("t3-perfetto-real-");
      const stateDir = Path.join(root, "state");
      Fs.mkdirSync(stateDir, { recursive: true });

      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const server = yield* HttpServer.HttpServer;
            const address = server.address;
            if (typeof address === "string" || !("port" in address)) {
              throw new Error("Expected TCP address");
            }
            const baseUrl = `http://127.0.0.1:${address.port}`;

            const minted = yield* AssetAccess.issueAssetUrl({
              resource: {
                _tag: "media-file",
                threadId: "thread-real" as never,
                path: realTrace,
                disposition: "attachment",
              },
              workspaceRoot: Path.dirname(realTrace),
            });

            yield* Effect.promise(async () => {
              const createRes = await fetch(`${baseUrl}/api/perfetto/sessions`, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ assetPath: minted.relativeUrl, preferredMode: "rpc" }),
              });
              expect(createRes.status).toBe(200);
              let session = (await createRes.json()) as {
                mode: string;
                status: string;
                sessionId: string;
                token: string;
                sizeBytes: number;
                uiUrl: string;
              };
              expect(session.mode).toBe("rpc");
              expect(session.sizeBytes).toBeGreaterThan(30_000_000);
              expect(session.uiUrl).toBe("/api/perfetto/ui/?t3_mode=rpc");

              const deadline = Date.now() + 20_000;
              while (session.status === "starting" && Date.now() < deadline) {
                await new Promise((r) => setTimeout(r, 400));
                const pollRes = await fetch(
                  `${baseUrl}/api/perfetto/sessions/${session.sessionId}/${session.token}/status`,
                );
                const poll = (await pollRes.json()) as { status: string };
                session = { ...session, status: poll.status };
              }
              expect(session.status).toBe("ready");

              // POST /status returns real Perfetto StatusResult protobuf loaded via /dev/fd/3.
              const tpStatusRes = await fetch(
                `${baseUrl}/api/perfetto/rpc/${session.sessionId}/${session.token}/status`,
                {
                  method: "POST",
                  headers: { origin: "https://remote-client.example" },
                },
              );
              expect(tpStatusRes.status).toBe(200);
              const statusBuf = Buffer.from(await tpStatusRes.arrayBuffer());
              expect(statusBuf.toString("latin1")).toContain("Perfetto v60");

              // Send real Perfetto TraceProcessorRpcStream protobuf frames over WebSocket:
              // 1) seq=0, request=TPM_GET_STATUS (10)
              // 2) seq=1, request=TPM_QUERY_STREAMING (3), query_args (field 103) = { sql_query: "SELECT 't3_ws_ok' AS tag, count(*) AS cnt FROM slice" }
              const sqlBytes = Buffer.from(
                "SELECT 't3_ws_ok' AS tag, count(*) AS cnt FROM slice",
                "utf8",
              );
              const queryArgsMsg = Buffer.concat([Buffer.from([0x0a, sqlBytes.length]), sqlBytes]);
              const queryRpcMsg = Buffer.concat([
                Buffer.from([0x08, 0x01, 0x10, 0x03, 0xba, 0x06, queryArgsMsg.length]),
                queryArgsMsg,
              ]);
              const queryStreamFrame = Buffer.concat([
                Buffer.from([0x0a, queryRpcMsg.length]),
                queryRpcMsg,
              ]);
              const statusStreamFrame = new Uint8Array([0x0a, 0x04, 0x08, 0x00, 0x10, 0x0a]);

              const wsCombinedReply = await new Promise<Buffer>((resolve, reject) => {
                const ws = new WebSocket(
                  `ws://127.0.0.1:${address.port}/api/perfetto/rpc/${session.sessionId}/${session.token}/websocket`,
                );
                ws.binaryType = "arraybuffer";
                const chunks: Buffer[] = [];
                ws.addEventListener("error", () => reject(new Error("WebSocket error")), {
                  once: true,
                });
                ws.addEventListener(
                  "open",
                  () => {
                    ws.send(statusStreamFrame);
                    ws.send(queryStreamFrame);
                  },
                  { once: true },
                );
                ws.addEventListener("message", (event) => {
                  chunks.push(
                    event.data instanceof ArrayBuffer
                      ? Buffer.from(event.data)
                      : Buffer.from(String(event.data)),
                  );
                  const text = Buffer.concat(chunks).toString("latin1");
                  if (text.includes("Perfetto v60") && text.includes("t3_ws_ok")) {
                    ws.close();
                    resolve(Buffer.concat(chunks));
                  }
                });
              });
              const wsText = wsCombinedReply.toString("latin1");
              expect(wsText).toContain("Perfetto v60");
              expect(wsText).toContain("t3_ws_ok");

              const closeRes = await fetch(
                `${baseUrl}/api/perfetto/sessions/${session.sessionId}/${session.token}/close`,
                { method: "POST" },
              );
              expect(closeRes.status).toBe(200);
            });
          }).pipe(
            Effect.provide(
              makeTestServerLayer({
                stateDir,
                traceProcessorBin: realBin,
                uiDir: realUi,
              }),
            ),
          ),
        ),
      );
    },
  );
});
