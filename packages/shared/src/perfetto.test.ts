import { describe, expect, it } from "vitest";

import {
  isOptionalPerfettoTracePath,
  isPerfettoTracePath,
  PERFETTO_WASM_MAX_GZIP_BYTES,
  PERFETTO_WASM_MAX_RAW_BYTES,
  shouldPreferServerTraceProcessor,
} from "./perfetto.ts";

describe("perfetto path & engine heuristics", () => {
  it("recognizes unambiguous Perfetto and PyTorch/Kineto trace extensions", () => {
    expect(isPerfettoTracePath("rank0.pftrace")).toBe(true);
    expect(isPerfettoTracePath("/tmp/run/gpu.PFTRACE.GZ")).toBe(true);
    expect(isPerfettoTracePath("step12.perfetto-trace")).toBe(true);
    expect(isPerfettoTracePath("model.perfetto")).toBe(true);
    expect(isPerfettoTracePath("worker0.pt.trace.json")).toBe(true);
    expect(isPerfettoTracePath("worker0.pt.trace.json.gz")).toBe(true);
    expect(isPerfettoTracePath("rank3.kineto.json.gz")).toBe(true);

    expect(isPerfettoTracePath("package.json")).toBe(false);
    expect(isPerfettoTracePath("archive.tar.gz")).toBe(false);
    expect(isPerfettoTracePath("notes.md")).toBe(false);
  });

  it("exposes optional Perfetto toggle for generic .json and .json.gz files", () => {
    expect(isOptionalPerfettoTracePath("trace_pdlrt_128k.json")).toBe(true);
    expect(isOptionalPerfettoTracePath("profile.json.gz")).toBe(true);
    expect(isOptionalPerfettoTracePath("worker0.pt.trace.json")).toBe(false);
    expect(isOptionalPerfettoTracePath("archive.tar.gz")).toBe(false);
    expect(isOptionalPerfettoTracePath("README.md")).toBe(false);
  });

  it("routes small traces to browser WASM and large traces to server trace_processor", () => {
    expect(shouldPreferServerTraceProcessor("small.pftrace", 20 * 1024 * 1024)).toBe(false);
    expect(shouldPreferServerTraceProcessor("border.pftrace", PERFETTO_WASM_MAX_RAW_BYTES)).toBe(
      false,
    );
    expect(shouldPreferServerTraceProcessor("large.pftrace", PERFETTO_WASM_MAX_RAW_BYTES + 1)).toBe(
      true,
    );

    expect(
      shouldPreferServerTraceProcessor("medium.trace.json.gz", PERFETTO_WASM_MAX_GZIP_BYTES),
    ).toBe(false);
    expect(
      shouldPreferServerTraceProcessor("huge.trace.json.gz", PERFETTO_WASM_MAX_GZIP_BYTES + 1),
    ).toBe(true);
  });
});
