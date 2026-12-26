// oxlint-disable effecttsgo/node-builtin-import -- lean synchronous local file reader for ~/.agents/skills/global/runtime-prompts.md
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

export const RUNTIME_PROMPT_SLOTS = [
  "human_turn",
  "delegate_sender",
  "writer_init",
  "writer_revision",
  "review_init",
  "review_followup",
  "callback_milestone",
  "patrol",
  "cold_audit_launcher",
  "cold_audit_observer",
  "task_resume",
] as const;

export type RuntimePromptSlot = (typeof RUNTIME_PROMPT_SLOTS)[number];

const ALLOWED_SLOT_SET: ReadonlySet<string> = new Set(RUNTIME_PROMPT_SLOTS);
const MAX_SLOT_ESCAPED_BYTES = 4_000;
const MAX_PROMPTS_FILE_BYTES = 256 * 1024;

// Must match ~/.agents/skills/engineering-workflow/scripts/test_runtime_prompts.py.
const TEMPLATE_EXPR_RE =
  /\{\{|\}\}|\$\{[^}]*\}|\$\([^)]*\)|<%|%>|\{%|%\}|\{[A-Za-z_][A-Za-z0-9_.-]*\}/;
const SCHEDULED_SLOT_MARKER_RE =
  /^\s*(?:\[slot:([a-z_]+)\]|#([a-z_]+))(?:[ \t]*\r?\n|[ \t]+|$)([\s\S]*)$/;

export const BUILTIN_RUNTIME_PROMPTS: Readonly<Record<RuntimePromptSlot, string>> = {
  // Minimal transport safeguards. Never restore a stale personal workflow on file failure.
  human_turn: "",
  delegate_sender: "交接时区分用户原话和你的建议，不扩大授权。",
  writer_init: "执行前核实原始任务和权限。上游建议可以质疑。",
  writer_revision: "",
  review_init: "独立只读。查原始证据，说明结论适用范围。",
  review_followup: "",
  callback_milestone: "",
  patrol: "按用户原始目标检查实际进展与风险。",
  cold_audit_launcher: "",
  cold_audit_observer: "独立只读。直接报告改变下一步的依据和时限，现场不可核实时明确指出。",
  task_resume: "核实最新原话与在途责任，历史记录不能授予权限。",
};

export interface LoadedRuntimePrompts {
  readonly missing?: readonly RuntimePromptSlot[];
  readonly slots: Readonly<Record<RuntimePromptSlot, string>>;
  readonly source: "file" | "builtin" | "fallback";
  readonly path?: string;
  readonly warning?: string;
}

export interface ResolvedRuntimePromptSlot {
  readonly text: string | undefined;
  readonly source: LoadedRuntimePrompts["source"];
  readonly path?: string;
  readonly warning?: string;
}

export type ResolvedMarkedRuntimePrompt =
  | {
      readonly matched: false;
      readonly disabled: false;
      readonly prompt: string;
    }
  | {
      readonly matched: true;
      readonly slot: RuntimePromptSlot;
      readonly disabled: boolean;
      readonly prompt: string;
      readonly remainder: string;
      readonly source: LoadedRuntimePrompts["source"];
      readonly path?: string;
      readonly warning?: string;
    };

export type ResolvedScheduledTaskPrompt = ResolvedMarkedRuntimePrompt;

interface CachedRuntimePrompts {
  readonly mtimeMs: number;
  readonly size: number;
  readonly result: LoadedRuntimePrompts;
}

const promptCache = new Map<string, CachedRuntimePrompts>();
const lastLoggedWarningByPath = new Map<string, string>();

function isErrno(error: unknown, code: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { readonly code?: unknown }).code === code
  );
}

function escapePromptXml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

/** Returns true once per distinct warning transition for a given prompt path so logs stay concise. */
export function shouldLogRuntimePromptWarning(
  pathKey: string | undefined,
  warning: string | undefined,
): boolean {
  const key = pathKey ?? "<default>";
  if (warning === undefined) {
    lastLoggedWarningByPath.delete(key);
    return false;
  }
  if (lastLoggedWarningByPath.get(key) === warning) {
    return false;
  }
  lastLoggedWarningByPath.set(key, warning);
  return true;
}

export function isRuntimePromptSlot(name: string): name is RuntimePromptSlot {
  return ALLOWED_SLOT_SET.has(name);
}

export function resolveRuntimePromptsPath(
  env: Readonly<Record<string, string | undefined>> = process.env,
):
  | { readonly kind: "path"; readonly path: string; readonly explicit: boolean }
  | { readonly kind: "invalid"; readonly reason: string }
  | { readonly kind: "none" } {
  const override = env.T3CODE_RUNTIME_PROMPTS_PATH?.trim();
  if (override) {
    if (!NodePath.isAbsolute(override) || override.endsWith(NodePath.sep)) {
      return {
        kind: "invalid",
        reason: `invalid T3CODE_RUNTIME_PROMPTS_PATH "${override}" (must be an absolute file path)`,
      };
    }
    return { kind: "path", path: override, explicit: true };
  }
  const home = env.HOME;
  if (!home || !NodePath.isAbsolute(home)) {
    return { kind: "none" };
  }
  return {
    kind: "path",
    path: NodePath.join(home, ".agents", "skills", "global", "runtime-prompts.md"),
    explicit: false,
  };
}

export function parseRuntimePromptsMarkdown(
  rawText: string,
):
  | { readonly ok: true; readonly slots: Partial<Record<RuntimePromptSlot, string>> }
  | { readonly ok: false; readonly reason: string } {
  const parsed: Partial<Record<RuntimePromptSlot, string>> = {};
  let currentSlot: RuntimePromptSlot | null = null;
  let buffer: string[] = [];
  let sawHeading = false;

  const flush = (): string | null => {
    if (currentSlot === null) return null;
    const body = buffer.join("\n").trim();
    buffer = [];
    if (TEMPLATE_EXPR_RE.test(body)) {
      return `template expression forbidden in slot "${currentSlot}"`;
    }
    const escapedBytes = Buffer.byteLength(escapePromptXml(body), "utf8");
    if (escapedBytes > MAX_SLOT_ESCAPED_BYTES) {
      return `slot "${currentSlot}" exceeds ${MAX_SLOT_ESCAPED_BYTES}B XML-escaped budget (${escapedBytes}B)`;
    }
    parsed[currentSlot] = body;
    return null;
  };

  for (const line of rawText.replaceAll("\r\n", "\n").replaceAll("\r", "\n").split("\n")) {
    if (line.startsWith("## ")) {
      const flushError = flush();
      if (flushError !== null) return { ok: false, reason: flushError };
      const slotName = line.slice(3).trim();
      if (!isRuntimePromptSlot(slotName)) {
        currentSlot = null;
        buffer = [];
        continue;
      }
      if (Object.prototype.hasOwnProperty.call(parsed, slotName)) {
        return { ok: false, reason: `duplicate slot heading "${slotName}"` };
      }
      currentSlot = slotName;
      sawHeading = true;
      buffer = [];
    } else if (currentSlot !== null) {
      buffer.push(line);
    }
  }
  const finalError = flush();
  if (finalError !== null) return { ok: false, reason: finalError };
  if (!sawHeading) {
    return { ok: false, reason: "no whitelisted ## <slot> headings found" };
  }
  return { ok: true, slots: parsed };
}

function fallbackResult(reason: string, filePath?: string): LoadedRuntimePrompts {
  const warning =
    filePath === undefined
      ? `runtime-prompts.md fallback to built-in defaults: ${reason}`
      : `runtime-prompts.md fallback to built-in defaults (${filePath}): ${reason}`;
  return {
    slots: BUILTIN_RUNTIME_PROMPTS,
    source: "fallback",
    ...(filePath === undefined ? {} : { path: filePath }),
    warning,
  };
}

/** Single-implementation hot-reloading reader for trusted local runtime-prompts.md. */
export function loadRuntimePromptsSync(
  env: Readonly<Record<string, string | undefined>> = process.env,
): LoadedRuntimePrompts {
  const resolved = resolveRuntimePromptsPath(env);
  if (resolved.kind === "none") {
    return { slots: BUILTIN_RUNTIME_PROMPTS, source: "builtin" };
  }
  if (resolved.kind === "invalid") {
    return fallbackResult(resolved.reason);
  }
  const filePath = resolved.path;
  try {
    const stat = NodeFS.statSync(filePath);
    if (!stat.isFile()) {
      promptCache.delete(filePath);
      return fallbackResult("target is not a regular file", filePath);
    }
    if (stat.size > MAX_PROMPTS_FILE_BYTES) {
      promptCache.delete(filePath);
      return fallbackResult(
        `file size ${stat.size}B exceeds ${MAX_PROMPTS_FILE_BYTES}B limit`,
        filePath,
      );
    }
    const cached = promptCache.get(filePath);
    if (cached !== undefined && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      return cached.result;
    }
    const raw = NodeFS.readFileSync(filePath, "utf8");
    const parsed = parseRuntimePromptsMarkdown(raw);
    const result: LoadedRuntimePrompts = parsed.ok
      ? {
          slots: { ...BUILTIN_RUNTIME_PROMPTS, ...parsed.slots },
          source: "file",
          path: filePath,
          missing: RUNTIME_PROMPT_SLOTS.filter((slot) => parsed.slots[slot] === undefined),
        }
      : fallbackResult(parsed.reason, filePath);
    promptCache.set(filePath, { mtimeMs: stat.mtimeMs, size: stat.size, result });
    return result;
  } catch (error) {
    promptCache.delete(filePath);
    if (isErrno(error, "ENOENT")) {
      return resolved.explicit
        ? fallbackResult("configured file does not exist", filePath)
        : { slots: BUILTIN_RUNTIME_PROMPTS, source: "builtin", path: filePath };
    }
    return fallbackResult(
      `unable to read file (${error instanceof Error ? error.message : String(error)})`,
      filePath,
    );
  }
}

export async function loadRuntimePrompts(
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<LoadedRuntimePrompts> {
  return loadRuntimePromptsSync(env);
}

export function resolveRuntimePromptSlotSync(
  slot: RuntimePromptSlot,
  env: Readonly<Record<string, string | undefined>> = process.env,
): ResolvedRuntimePromptSlot {
  const loaded = loadRuntimePromptsSync(env);
  const value = loaded.slots[slot];
  if (
    env.T3CODE_DECISION_PILOT === "1" &&
    (loaded.source === "builtin" || loaded.missing?.includes(slot))
  ) {
    return {
      text: value || undefined,
      source: "fallback",
      warning: `Missing workflow prompt: ${slot}. Using minimal fallback.`,
    };
  }
  return {
    text: value.length > 0 ? value : undefined,
    source: loaded.source,
    ...(loaded.path === undefined ? {} : { path: loaded.path }),
    ...(loaded.warning === undefined ? {} : { warning: loaded.warning }),
  };
}

export async function resolveRuntimePromptSlot(
  slot: RuntimePromptSlot,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<ResolvedRuntimePromptSlot> {
  return resolveRuntimePromptSlotSync(slot, env);
}

/**
 * Parses a leading `[slot:<slot>]` or `#<slot>` marker (whitelisted slots only) without resolving
 * the slot body.
 */
export function parseLeadingRuntimePromptMarker(
  prompt: string,
):
  | { readonly matched: false }
  | { readonly matched: true; readonly slot: RuntimePromptSlot; readonly remainder: string } {
  const match = SCHEDULED_SLOT_MARKER_RE.exec(prompt);
  if (match === null) {
    return { matched: false };
  }
  const candidateSlot = match[1] ?? match[2];
  if (candidateSlot === undefined || !isRuntimePromptSlot(candidateSlot)) {
    return { matched: false };
  }
  return {
    matched: true,
    slot: candidateSlot,
    remainder: (match[3] ?? "").trim(),
  };
}

/**
 * Resolves a prompt that starts with `[slot:<slot>]` or `#<slot>` (whitelisted slots only)
 * synchronously from hot-reloaded `runtime-prompts.md`. Unmarked or unknown slots pass through untouched.
 */
export function resolveMarkedRuntimePromptSync(
  prompt: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): ResolvedMarkedRuntimePrompt {
  const parsed = parseLeadingRuntimePromptMarker(prompt);
  if (!parsed.matched) {
    return { matched: false, disabled: false, prompt };
  }
  const { slot: candidateSlot, remainder } = parsed;
  const resolved = resolveRuntimePromptSlotSync(candidateSlot, env);
  if (resolved.text === undefined) {
    return {
      matched: true,
      slot: candidateSlot,
      disabled: true,
      prompt: "",
      remainder,
      source: resolved.source,
      ...(resolved.path === undefined ? {} : { path: resolved.path }),
      ...(resolved.warning === undefined ? {} : { warning: resolved.warning }),
    };
  }
  return {
    matched: true,
    slot: candidateSlot,
    disabled: false,
    prompt: remainder.length > 0 ? `${resolved.text}\n\n${remainder}` : resolved.text,
    remainder,
    source: resolved.source,
    ...(resolved.path === undefined ? {} : { path: resolved.path }),
    ...(resolved.warning === undefined ? {} : { warning: resolved.warning }),
  };
}

/**
 * Resolves a scheduled task prompt that starts with `[slot:<slot>]` or `#<slot>` (whitelisted
 * slots only) at wakeup time. Unmarked prompts or unknown slot names are returned untouched.
 */
export async function resolveScheduledTaskPrompt(
  prompt: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<ResolvedScheduledTaskPrompt> {
  return resolveMarkedRuntimePromptSync(prompt, env);
}

/** @internal Exposed for tests that reset process-local cache/warning deduplication state. */
export function clearRuntimePromptsCacheForTests(): void {
  promptCache.clear();
  lastLoggedWarningByPath.clear();
}
