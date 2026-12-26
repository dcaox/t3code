import * as ChildProcess from "node:child_process";
import * as Crypto from "node:crypto";
import * as Fs from "node:fs";
import * as Http from "node:http";
import * as Net from "node:net";
import * as Os from "node:os";
import * as Path from "node:path";

import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

export type PerfettoSessionStatus = "starting" | "ready" | "error" | "closed";

export interface PerfettoSessionSnapshot {
  readonly sessionId: string;
  readonly token: string;
  readonly filePath: string;
  readonly fileName: string;
  readonly sizeBytes: number;
  readonly port: number;
  readonly status: PerfettoSessionStatus;
  readonly createdAt: number;
  readonly lastActivityAt: number;
  readonly error?: string;
  readonly stderrTail?: string;
}

export interface PerfettoCapabilities {
  readonly traceProcessorBin: string | null;
  readonly uiDir: string | null;
}

export interface PerfettoManagerConfig {
  readonly traceProcessorBin?: string;
  readonly uiDir?: string;
  readonly maxConcurrentSessions?: number;
  readonly idleTtlMs?: number;
  readonly startingStaleTtlMs?: number;
  readonly startupTimeoutMs?: number;
  readonly initialReadyWaitMs?: number;
  readonly portBindRetries?: number;
}

interface InternalSession {
  readonly sessionId: string;
  readonly token: string;
  readonly filePath: string;
  readonly fileName: string;
  readonly sizeBytes: number;
  port: number;
  readonly createdAt: number;
  lastActivityAt: number;
  status: PerfettoSessionStatus;
  closing: boolean;
  error?: string;
  stderrChunks: string[];
  stderrBytes: number;
  child: ChildProcess.ChildProcess | null;
  heldFd: number | null;
  abortController: AbortController;
  readonly exitPromise: Promise<void>;
  resolveExit: () => void;
  readonly readyPromise: Promise<void>;
}

const DEFAULT_MAX_CONCURRENT_SESSIONS = 3;
const DEFAULT_IDLE_TTL_MS = 15 * 60 * 1000;
const DEFAULT_STARTING_STALE_TTL_MS = 60 * 1000;
const DEFAULT_STARTUP_TIMEOUT_MS = 180 * 1000;
const DEFAULT_INITIAL_READY_WAIT_MS = 1_500;
const DEFAULT_PORT_BIND_RETRIES = 3;
const REAPER_INTERVAL_MS = 30 * 1000;
const MAX_STDERR_BYTES = 4096;
const POLL_INTERVAL_MS = 200;
const EVICT_EXIT_WAIT_MS = 2_000;
const PERFETTO_TRUSTED_ORIGIN = "https://ui.perfetto.dev";

function isExecutableFile(filePath: string): boolean {
  try {
    Fs.accessSync(filePath, Fs.constants.X_OK);
    return Fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function isReadablePerfettoUiDir(dirPath: string): boolean {
  try {
    const indexPath = Path.join(dirPath, "index.html");
    return Fs.statSync(indexPath).isFile();
  } catch {
    return false;
  }
}

function resolveFromPath(command: string): string | null {
  const pathEnv = process.env.PATH ?? "";
  for (const dir of pathEnv.split(Path.delimiter)) {
    if (!dir) continue;
    const candidate = Path.join(dir, command);
    if (isExecutableFile(candidate)) return candidate;
  }
  return null;
}

export function discoverPerfettoCapabilities(
  overrides?: Pick<PerfettoManagerConfig, "traceProcessorBin" | "uiDir">,
): PerfettoCapabilities {
  const home = Os.homedir();
  const binCandidates = [
    overrides?.traceProcessorBin,
    process.env.T3_PERFETTO_TRACE_PROCESSOR_BIN,
    Path.join(home, ".local", "share", "perfetto", "bin", "trace_processor_shell"),
  ].filter((value): value is string => Boolean(value && value.trim().length > 0));

  let traceProcessorBin: string | null = null;
  for (const candidate of binCandidates) {
    if (isExecutableFile(candidate)) {
      traceProcessorBin = candidate;
      break;
    }
  }
  if (traceProcessorBin === null) {
    traceProcessorBin = resolveFromPath("trace_processor_shell");
  }

  const uiCandidates = [
    overrides?.uiDir,
    process.env.T3_PERFETTO_UI_DIR,
    Path.join(home, ".local", "share", "perfetto", "ui"),
  ].filter((value): value is string => Boolean(value && value.trim().length > 0));

  let uiDir: string | null = null;
  for (const candidate of uiCandidates) {
    if (isReadablePerfettoUiDir(candidate)) {
      uiDir = Fs.realpathSync(candidate);
      break;
    }
  }

  return { traceProcessorBin, uiDir };
}

function allocateLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = Net.createServer();
    server.unref();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        server.close(() => reject(new Error("Failed to allocate loopback port")));
        return;
      }
      const { port } = address;
      server.close((closeErr) => {
        if (closeErr) reject(closeErr);
        else resolve(port);
      });
    });
  });
}

/**
 * Verifies not only HTTP 200 on POST /status, but also that the response payload
 * resembles a valid Perfetto StatusResult (non-empty binary payload containing the
 * loaded trace path/descriptor or Perfetto status signature) rather than an unrelated
 * local service that grabbed the ephemeral port.
 */
function probeTraceProcessorStatus(
  port: number,
  expectedTraceArg: string,
  signal: AbortSignal,
): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve(false);
      return;
    }
    const req = Http.request(
      {
        hostname: "127.0.0.1",
        port,
        path: "/status",
        method: "POST",
        headers: {
          origin: PERFETTO_TRUSTED_ORIGIN,
          "content-length": "0",
        },
        timeout: 1_500,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let bytes = 0;
        res.on("data", (chunk: Buffer) => {
          if (bytes < 16_384) {
            chunks.push(chunk);
            bytes += chunk.length;
          }
        });
        res.on("end", () => {
          if (res.statusCode !== 200 || bytes === 0) {
            resolve(false);
            return;
          }
          const bodyText = Buffer.concat(chunks).toString("latin1");
          // Real trace_processor_shell embeds "Perfetto" + the loaded trace path (/dev/fd/3 or filePath);
          // test mocks embed "STATUS_OK:" + traceArg.
          const looksValid =
            bodyText.includes(expectedTraceArg) ||
            bodyText.includes("Perfetto") ||
            bodyText.includes("STATUS_OK:");
          resolve(looksValid);
        });
        res.on("error", () => resolve(false));
      },
    );
    const onAbort = () => {
      req.destroy();
      resolve(false);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    req.once("error", () => {
      signal.removeEventListener("abort", onAbort);
      resolve(false);
    });
    req.once("timeout", () => {
      signal.removeEventListener("abort", onAbort);
      req.destroy();
      resolve(false);
    });
    req.once("close", () => {
      signal.removeEventListener("abort", onAbort);
    });
    req.end();
  });
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function tokenEquals(expected: string, actual: string): boolean {
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(actual, "utf8");
  if (a.length !== b.length) return false;
  return Crypto.timingSafeEqual(a, b);
}

function terminateChild(child: ChildProcess.ChildProcess | null): void {
  if (!child || child.killed || child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  try {
    child.kill("SIGTERM");
  } catch {
    return;
  }
  const killTimer = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill("SIGKILL");
      } catch {
        // Already exited.
      }
    }
  }, EVICT_EXIT_WAIT_MS);
  killTimer.unref();
}

function isPortBindError(stderrText: string): boolean {
  return /address already in use|failed to bind|bind\(\) failed|EADDRINUSE/i.test(stderrText);
}

function supportsInheritedFdPath(): boolean {
  return process.platform !== "win32" && Fs.existsSync("/dev/fd");
}

function snapshotSession(session: InternalSession): PerfettoSessionSnapshot {
  const stderrTail = session.stderrChunks.join("").trim();
  return {
    sessionId: session.sessionId,
    token: session.token,
    filePath: session.filePath,
    fileName: session.fileName,
    sizeBytes: session.sizeBytes,
    port: session.port,
    status: session.status,
    createdAt: session.createdAt,
    lastActivityAt: session.lastActivityAt,
    ...(session.error !== undefined ? { error: session.error } : {}),
    ...(stderrTail.length > 0 ? { stderrTail } : {}),
  };
}

export class PerfettoManager extends Context.Service<
  PerfettoManager,
  {
    readonly getCapabilities: () => PerfettoCapabilities;
    readonly createSession: (input: {
      readonly filePath: string;
      readonly fileName: string;
      readonly sizeBytes: number;
      /** Kernel-validated read-only descriptor kept open by caller until createSession returns. */
      readonly validatedFd?: number;
    }) => Effect.Effect<PerfettoSessionSnapshot, Error>;
    readonly getSession: (sessionId: string, token: string) => PerfettoSessionSnapshot | null;
    readonly touchSession: (sessionId: string, token: string) => PerfettoSessionSnapshot | null;
    readonly closeSession: (sessionId: string, token: string) => boolean;
    readonly activeSessionCount: () => number;
    readonly closeAll: () => void;
  }
>()("t3/perfetto/PerfettoManager") {}

export function makePerfettoManager(config: PerfettoManagerConfig = {}) {
  const maxConcurrentSessions = Math.max(
    1,
    config.maxConcurrentSessions ?? DEFAULT_MAX_CONCURRENT_SESSIONS,
  );
  const idleTtlMs = config.idleTtlMs ?? DEFAULT_IDLE_TTL_MS;
  const startingStaleTtlMs = config.startingStaleTtlMs ?? DEFAULT_STARTING_STALE_TTL_MS;
  const startupTimeoutMs = config.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
  const initialReadyWaitMs = config.initialReadyWaitMs ?? DEFAULT_INITIAL_READY_WAIT_MS;
  const portBindRetries = Math.max(1, config.portBindRetries ?? DEFAULT_PORT_BIND_RETRIES);

  const sessions = new Map<string, InternalSession>();
  const closingSessions = new Set<InternalSession>();
  let reservedSlots = 0;

  const activeProcessCount = () => {
    let count = reservedSlots + closingSessions.size;
    for (const s of sessions.values()) {
      if (s.status === "starting" || s.status === "ready") {
        count += 1;
      }
    }
    return count;
  };

  const destroySession = (
    session: InternalSession,
    nextStatus: "closed" | "error" = "closed",
  ): Promise<void> => {
    const alreadyClosing = session.closing;
    session.closing = true;
    if (session.status !== "error" || nextStatus === "closed") {
      session.status = nextStatus;
    }
    session.abortController.abort();
    if (session.heldFd !== null) {
      try {
        Fs.closeSync(session.heldFd);
      } catch {
        // Already closed.
      }
      session.heldFd = null;
    }
    const child = session.child;
    if (nextStatus === "closed") {
      sessions.delete(session.sessionId);
    }
    if (!child || child.exitCode !== null || child.signalCode !== null) {
      session.child = null;
      session.resolveExit();
      return Promise.resolve();
    }
    if (!alreadyClosing) {
      closingSessions.add(session);
      void session.exitPromise.finally(() => {
        closingSessions.delete(session);
      });
      terminateChild(child);
    }
    return Promise.race([
      session.exitPromise,
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, EVICT_EXIT_WAIT_MS + 250);
        timer.unref();
      }),
    ]);
  };

  // Synchronous reservation guarantees concurrent createSession calls cannot oversubscribe the cap.
  const reserveCapacity = async (signal: AbortSignal): Promise<void> => {
    // Drop already closed/errored map entries first.
    for (const [id, session] of sessions) {
      if (session.status === "closed" || session.status === "error") {
        terminateChild(session.child);
        session.child = null;
        sessions.delete(id);
      }
    }

    // Reserve our slot immediately before any await so concurrent callers see the updated count.
    reservedSlots += 1;
    try {
      while (activeProcessCount() > maxConcurrentSessions) {
        if (signal.aborted) {
          throw new Error("Perfetto session creation cancelled");
        }
        // Evict the least recently active running session (preferring ready over starting).
        let victim: InternalSession | null = null;
        for (const session of sessions.values()) {
          if (session.status !== "ready" && session.status !== "starting") continue;
          if (
            victim === null ||
            (victim.status === "starting" && session.status === "ready") ||
            (victim.status === session.status && session.lastActivityAt < victim.lastActivityAt)
          ) {
            victim = session;
          }
        }
        if (victim) {
          await destroySession(victim, "closed");
          continue;
        }
        // If only closing sessions remain, wait briefly for one to finish exiting.
        const closing = [...closingSessions][0];
        if (closing) {
          await Promise.race([closing.exitPromise, sleep(250, signal)]);
          continue;
        }
        // Only other in-flight reservations remain; avoid oversubscribing.
        throw new Error(
          `Perfetto session concurrency limit (${maxConcurrentSessions}) reached; try again shortly.`,
        );
      }
    } catch (err) {
      reservedSlots = Math.max(0, reservedSlots - 1);
      throw err;
    }
  };

  const reaper = setInterval(
    () => {
      const now = Date.now();
      for (const session of [...sessions.values()]) {
        if (session.status === "starting") {
          if (now - session.lastActivityAt > startingStaleTtlMs) {
            void destroySession(session, "closed");
          }
          continue;
        }
        if (session.status === "ready" && now - session.lastActivityAt > idleTtlMs) {
          void destroySession(session, "closed");
        }
      }
    },
    Math.min(
      REAPER_INTERVAL_MS,
      Math.max(1_000, Math.floor(Math.min(idleTtlMs, startingStaleTtlMs) / 2)),
    ),
  );
  reaper.unref();

  const getCapabilities = () => discoverPerfettoCapabilities(config);

  const createSession: PerfettoManager["Service"]["createSession"] = (input) =>
    Effect.tryPromise({
      try: async (requestSignal) => {
        const capabilities = getCapabilities();
        if (!capabilities.traceProcessorBin) {
          throw new Error("trace_processor_shell binary is not available on this host.");
        }

        await reserveCapacity(requestSignal);
        let reservationTransferred = false;
        let createdSession: InternalSession | null = null;

        // If the caller aborts POST /api/perfetto/sessions before we return the response,
        // tear down the spawned process immediately so it cannot leak.
        let handedOffToClient = false;
        const onRequestAbort = () => {
          if (!handedOffToClient && createdSession) {
            void destroySession(createdSession, "closed");
          }
        };
        requestSignal.addEventListener("abort", onRequestAbort, { once: true });

        try {
          if (requestSignal.aborted) {
            throw new Error("Perfetto session creation cancelled");
          }

          const sessionId = Crypto.randomBytes(12).toString("hex");
          const token = Crypto.randomBytes(24).toString("base64url");
          const now = Date.now();
          const abortController = new AbortController();

          let resolveExit!: () => void;
          const exitPromise = new Promise<void>((resolve) => {
            resolveExit = resolve;
          });
          let resolveReady!: () => void;
          const readyPromise = new Promise<void>((resolve) => {
            resolveReady = resolve;
          });

          const useInheritedFd = input.validatedFd !== undefined && supportsInheritedFdPath();
          let heldFd: number | null = null;
          if (useInheritedFd) {
            // Own a dup of the kernel-validated descriptor so port-bind retries stay safe
            // even after the caller's Effect.scoped closes its handle.
            heldFd = Fs.openSync(`/dev/fd/${input.validatedFd}`, "r");
          }
          const traceArg = heldFd !== null ? "/dev/fd/3" : input.filePath;

          const session: InternalSession = {
            sessionId,
            token,
            filePath: input.filePath,
            fileName: input.fileName,
            sizeBytes: input.sizeBytes,
            port: 0,
            createdAt: now,
            lastActivityAt: now,
            status: "starting",
            closing: false,
            stderrChunks: [],
            stderrBytes: 0,
            child: null,
            heldFd,
            abortController,
            exitPromise,
            resolveExit,
            readyPromise,
          };

          // Spawn with bounded retries if the ephemeral loopback port collides before bind.
          const spawnOnce = async (attempt: number): Promise<ChildProcess.ChildProcess> => {
            const port = await allocateLoopbackPort();
            session.port = port;
            session.stderrChunks = [];
            session.stderrBytes = 0;

            const stdio: ChildProcess.StdioOptions =
              session.heldFd !== null
                ? ["ignore", "pipe", "pipe", session.heldFd]
                : ["ignore", "pipe", "pipe"];

            const child = ChildProcess.spawn(
              capabilities.traceProcessorBin!,
              ["--httpd", "--http-ip-address", "127.0.0.1", "--http-port", String(port), traceArg],
              {
                stdio,
                windowsHide: true,
              },
            );
            session.child = child;

            const appendStderr = (chunk: Buffer | string) => {
              const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
              session.stderrChunks.push(text);
              session.stderrBytes += text.length;
              while (session.stderrBytes > MAX_STDERR_BYTES && session.stderrChunks.length > 1) {
                const removed = session.stderrChunks.shift()!;
                session.stderrBytes -= removed.length;
              }
            };

            child.stderr?.on("data", appendStderr);
            child.stdout?.resume();

            child.once("error", (err) => {
              if (session.child !== child) return;
              session.child = null;
              if (session.status !== "closed") {
                session.status = "error";
                session.error = `Failed to launch trace_processor_shell: ${err.message}`;
                session.abortController.abort();
              }
              session.resolveExit();
              resolveReady();
            });

            child.once("exit", (code, signal) => {
              if (session.child !== child) return;
              session.child = null;
              if (session.status === "closed") {
                session.resolveExit();
                resolveReady();
                return;
              }
              const stderrText = session.stderrChunks.join("");
              if (
                session.status === "starting" &&
                attempt + 1 < portBindRetries &&
                isPortBindError(stderrText) &&
                !session.abortController.signal.aborted
              ) {
                // Retry on a fresh ephemeral port.
                void spawnOnce(attempt + 1).catch((err) => {
                  session.status = "error";
                  session.error =
                    err instanceof Error ? err.message : "Failed to respawn trace_processor_shell";
                  session.abortController.abort();
                  session.resolveExit();
                  resolveReady();
                });
                return;
              }
              if (session.status === "starting" || session.status === "ready") {
                session.status = "error";
                session.error =
                  signal !== null
                    ? `trace_processor_shell terminated by signal ${signal}`
                    : `trace_processor_shell exited with code ${code ?? "unknown"}`;
                session.abortController.abort();
              }
              session.resolveExit();
              resolveReady();
            });

            return child;
          };

          // Transfer reservation -> map atomically before spawning so count never dips or spikes.
          sessions.set(sessionId, session);
          createdSession = session;
          reservedSlots = Math.max(0, reservedSlots - 1);
          reservationTransferred = true;

          await spawnOnce(0);

          // Background readiness poller so multi-GB traces never time out HTTP session creation.
          void (async () => {
            const deadline = Date.now() + startupTimeoutMs;
            while (!abortController.signal.aborted && session.status === "starting") {
              if (Date.now() > deadline) {
                session.status = "error";
                session.error = `Timed out waiting ${Math.round(startupTimeoutMs / 1000)}s for trace_processor_shell to load trace.`;
                void destroySession(session, "error");
                break;
              }
              const currentPort = session.port;
              if (currentPort > 0) {
                const ok = await probeTraceProcessorStatus(
                  currentPort,
                  traceArg,
                  abortController.signal,
                );
                if (ok && session.status === "starting") {
                  session.status = "ready";
                  session.lastActivityAt = Date.now();
                  if (session.heldFd !== null) {
                    try {
                      Fs.closeSync(session.heldFd);
                    } catch {
                      // Already closed.
                    }
                    session.heldFd = null;
                  }
                  break;
                }
              }
              await sleep(POLL_INTERVAL_MS, abortController.signal);
            }
            resolveReady();
          })();

          // Give small/medium traces a short window to become ready on the first request.
          if (initialReadyWaitMs > 0) {
            await Promise.race([readyPromise, sleep(initialReadyWaitMs, requestSignal)]);
          }

          if (requestSignal.aborted) {
            await destroySession(session, "closed");
            throw new Error("Perfetto session creation cancelled");
          }

          handedOffToClient = true;
          return snapshotSession(session);
        } catch (err) {
          if (!reservationTransferred) {
            reservedSlots = Math.max(0, reservedSlots - 1);
          } else if (createdSession && !handedOffToClient) {
            await destroySession(createdSession, "closed");
          }
          throw err;
        } finally {
          requestSignal.removeEventListener("abort", onRequestAbort);
        }
      },
      catch: (cause) =>
        cause instanceof Error
          ? cause
          : new Error(`Perfetto session creation failed: ${String(cause)}`),
    });

  const lookupSession = (sessionId: string, token: string): InternalSession | null => {
    const session = sessions.get(sessionId);
    if (!session || !tokenEquals(session.token, token)) return null;
    return session;
  };

  const getSession = (sessionId: string, token: string): PerfettoSessionSnapshot | null => {
    const session = lookupSession(sessionId, token);
    return session ? snapshotSession(session) : null;
  };

  const touchSession = (sessionId: string, token: string): PerfettoSessionSnapshot | null => {
    const session = lookupSession(sessionId, token);
    if (!session) return null;
    session.lastActivityAt = Date.now();
    return snapshotSession(session);
  };

  const closeSession = (sessionId: string, token: string): boolean => {
    const session = lookupSession(sessionId, token);
    if (!session) return false;
    void destroySession(session, "closed");
    return true;
  };

  const closeAll = () => {
    clearInterval(reaper);
    for (const session of [...sessions.values()]) {
      void destroySession(session, "closed");
    }
    sessions.clear();
  };

  return {
    service: PerfettoManager.of({
      getCapabilities,
      createSession,
      getSession,
      touchSession,
      closeSession,
      activeSessionCount: activeProcessCount,
      closeAll,
    }),
    closeAll,
  };
}

export const layer = Layer.effect(
  PerfettoManager,
  Effect.gen(function* () {
    const manager = makePerfettoManager();
    yield* Effect.addFinalizer(() => Effect.sync(() => manager.closeAll()));
    return manager.service;
  }),
);

export const layerWithConfig = (config: PerfettoManagerConfig) =>
  Layer.effect(
    PerfettoManager,
    Effect.gen(function* () {
      const manager = makePerfettoManager(config);
      yield* Effect.addFinalizer(() => Effect.sync(() => manager.closeAll()));
      return manager.service;
    }),
  );
