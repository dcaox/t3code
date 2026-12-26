export const PERFETTO_ROUTE_PREFIX = "/api/perfetto";

/**
 * Thresholds above which we default to the server-side `trace_processor_shell`
 * RPC engine instead of loading the entire trace into browser WASM memory.
 * Gzipped PyTorch/Kineto JSON traces commonly expand 10-20x in memory.
 */
export const PERFETTO_WASM_MAX_RAW_BYTES = 150 * 1024 * 1024;
export const PERFETTO_WASM_MAX_GZIP_BYTES = 50 * 1024 * 1024;

const PERFETTO_AUTO_EXTENSIONS = [
  ".pftrace",
  ".pftrace.gz",
  ".perfetto-trace",
  ".perfetto-trace.gz",
  ".perfetto",
  ".perfetto.gz",
  ".trace.json",
  ".trace.json.gz",
  ".kineto.json",
  ".kineto.json.gz",
] as const;

const PERFETTO_OPTIONAL_EXTENSIONS = [".json", ".json.gz"] as const;

export function isPerfettoTracePath(filePath: string): boolean {
  const lower = filePath.trim().toLowerCase();
  return PERFETTO_AUTO_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

export function isOptionalPerfettoTracePath(filePath: string): boolean {
  const lower = filePath.trim().toLowerCase();
  if (isPerfettoTracePath(lower)) return false;
  return PERFETTO_OPTIONAL_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

export function shouldPreferServerTraceProcessor(filePath: string, sizeBytes: number): boolean {
  const lower = filePath.trim().toLowerCase();
  if (lower.endsWith(".gz")) {
    return sizeBytes > PERFETTO_WASM_MAX_GZIP_BYTES;
  }
  return sizeBytes > PERFETTO_WASM_MAX_RAW_BYTES;
}
