// oxlint-disable effecttsgo/node-builtin-import -- read-only local runtime prompt loader needs atomic O_NOFOLLOW/O_NONBLOCK open+fstat and SHA-256 cache validation
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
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
const CACHE_CAPACITY = 16;

// Must match ~/.agents/skills/engineering-workflow/scripts/test_runtime_prompts.py.
const TEMPLATE_EXPR_RE =
  /\{\{|\}\}|\$\{[^}]*\}|\$\([^)]*\)|<%|%>|\{%|%\}|\{[A-Za-z_][A-Za-z0-9_.-]*\}/;
const SCHEDULED_SLOT_MARKER_RE =
  /^\s*(?:\[slot:([a-z_]+)\]|#([a-z_]+))(?:[ \t]*\r?\n|[ \t]+|$)([\s\S]*)$/;

export const BUILTIN_RUNTIME_PROMPTS: Readonly<Record<RuntimePromptSlot, string>> = {
  human_turn:
    "理解用户真正想改变的结果，遵守明确要求。别让举例或局部问题限制思考，主动发现影响结果的其他关键因素。根据事实独立判断。",
  delegate_sender:
    "交代这项工作要为用户取得什么结果、必须遵守的条件、可自主决定的范围和原始依据。让接手人有能力发现你遗漏的问题和更好的路径。只把有真实依据的依赖和限制交给他。",
  writer_init: [
    "对本方向的实际结果和取得结果的过程负责。从用户原始要求和真实现场独立判断，找出决定结果的因素、当前可用的能力和更有效的路径。发现交办有遗漏或前提有误时，主动纠正，涉及整体取舍时交回依据。",
    "",
    "每次重要投入前，判断它能取得什么必要结果、消除什么关键未知，或建立什么必需能力。利用已有成果，持续改进开发与验证过程，保留可独立核实的证据。阶段汇报与记录状态时，一并说明各阶段实际耗时、主要等待或返工，以及你对过程效率与改进空间的判断。",
  ].join("\n"),
  writer_revision:
    "核对原话，判断哪些要求、技术前提和在途工作受到影响。更新相关行动，确认重要撤回已经生效，继续不受影响的工作。",
  review_init: [
    "根据用户要求和真实运行条件独立判断：这项工作能否解决真正值得解决的问题，有无更简路径或会改变结论的重要遗漏，再核对实际实现与证据。",
    "",
    "只沿真实上游生产者实际会产生的数据和调用路径找反例；本机自产文件与数据库默认视为受信输入，禁止构造本机投毒、越权或跨类型合成畸形输入。仅当缺陷会导致静默错结果、昂贵资源空烧或破坏外部状态时才要求修改；若最坏后果只是本地立即抛错退出（Fail-Fast），严禁要求增加防御代码或阻断放行。",
  ].join("\n"),
  review_followup:
    "只核实上轮实质缺陷的修复是否生效或引入真实回归，沿用已成立证据。禁止在复审轮追加首轮未提的防御性要求；真实主路径成立即结束审阅。",
  callback_milestone:
    "这次实际取得了什么，解决了用户完整目标中的哪一部分？对照各阶段实际耗时、等待或返工与独立观测证据，判断取得结果的过程是否高效、还存在哪些重要损失、机会和未知，据此决定下一步最值得做什么。准备停止、停用巡航或建议交付前，回到完整委托核实已取得结果、剩余差距及在途责任与资源退出。",
  patrol: [
    "直接核查各方向的执行、产物和审阅原件。自上次核实以来，取得了哪些实际结果，消除了哪些重要未知？主要时间和资源花在哪里，这些投入与取得的进展是否相称？",
    "",
    "结合当时可用的条件，检查有没有更早取得同等可靠结果的办法、未被上报的损失或共同忽略的机会。当工具结论影响后续投入、等待或停止时，核实它实际观察了什么、遗漏了什么，必要时用独立来源交叉验证。暂时缺少某项条件时，继续可独立推进的工作，保留履行剩余委托所需的监督和恢复安排。根据当前目标和现场调整必要的行动，核实重要纠正和资源退出。健康推进时保持安静。",
  ].join("\n"),
  cold_audit_launcher:
    "核对当前任务是否仍有待履行的委托、在途责任、未处理变化或无法确认的现场。若需要审计且没有同一任务的冷审在途，按指定模板启动新的只读独立观察者，提供原始材料及观察入口，不附主控结论。核实实际启动和结果回传。定时唤醒不扩大授权。",
  cold_audit_observer: [
    "你是本次独立观察者，只读核查整个任务。先根据用户原始要求和真实现场形成判断，再与主控的计划和解释比较。",
    "",
    "直接查看业务写者、审阅者和主控实际做过什么、取得了什么，时间与资源花在哪里。结合当时可获得的信息和条件，判断这段时间的进展是否合理。主动寻找所有人可能共同忽略的问题、更有效的路径，以及没有传到主控面前的执行损失。当工具结论影响后续投入、等待或停止时，核实它实际观察了什么、遗漏了什么，必要时用独立来源交叉验证；暂时缺少某项条件时，确认仍保留了履行剩余委托所需的监督和恢复安排。",
    "",
    "统计只提供线索。核实影响判断的数据和覆盖范围，也检查统计没有突出、已经成功或缺少可见活动的工作。有本地产物或回执时直接查实物，必要时按锚点定向追查原件，取证充分即止。",
    "",
    "报告足以改变行动的发现、原始依据、实际影响和可行调整。说明影响结论的观察缺口。没有实质发现时简短说明核查范围与结论。",
  ].join("\n"),
  task_resume:
    "根据当前用户要求和可核实的现场恢复工作。检查此前判断依赖的条件是否仍然成立，有哪些修订或实际变化会影响下一步。核实仍在进行的工作与责任归属，按当前决定补齐必要的原话、证据和专业细则。",
};

export interface LoadedRuntimePrompts {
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

export type ResolvedScheduledTaskPrompt =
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
      readonly source: LoadedRuntimePrompts["source"];
      readonly path?: string;
      readonly warning?: string;
    };

interface PromptFileIdentity {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly size: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
  readonly sha256: string;
}

interface CachedRuntimePrompts {
  readonly identity: PromptFileIdentity;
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

function hasForbiddenPathChars(value: string): boolean {
  return /[\0\r\n\u2028\u2029\u0085]/.test(value);
}

function escapePromptXml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function ownedNotGroupOrWorldWritable(stat: NodeFS.BigIntStats): boolean {
  return (
    process.getuid !== undefined &&
    stat.uid === BigInt(process.getuid()) &&
    (stat.mode & 0o022n) === 0n
  );
}

function samePromptFileIdentity(a: PromptFileIdentity, b: PromptFileIdentity): boolean {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs &&
    a.sha256 === b.sha256
  );
}

function rememberCache(
  filePath: string,
  identity: PromptFileIdentity,
  result: LoadedRuntimePrompts,
): void {
  promptCache.delete(filePath);
  if (promptCache.size >= CACHE_CAPACITY) {
    const oldest = promptCache.keys().next().value;
    if (oldest !== undefined) promptCache.delete(oldest);
  }
  promptCache.set(filePath, { identity, result });
}

function lookupCache(filePath: string, identity: PromptFileIdentity): LoadedRuntimePrompts | null {
  const entry = promptCache.get(filePath);
  if (entry === undefined) return null;
  if (!samePromptFileIdentity(entry.identity, identity)) {
    promptCache.delete(filePath);
    return null;
  }
  promptCache.delete(filePath);
  promptCache.set(filePath, entry);
  return entry.result;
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
  const override = env.T3CODE_RUNTIME_PROMPTS_PATH;
  if (override !== undefined && override.trim().length > 0) {
    const trimmed = override.trim();
    if (
      hasForbiddenPathChars(trimmed) ||
      !NodePath.isAbsolute(trimmed) ||
      trimmed.endsWith(NodePath.sep)
    ) {
      return {
        kind: "invalid",
        reason: `invalid T3CODE_RUNTIME_PROMPTS_PATH "${trimmed}" (must be an absolute file path)`,
      };
    }
    return { kind: "path", path: trimmed, explicit: true };
  }
  const home = env.HOME;
  if (!home || !home.startsWith("/") || hasForbiddenPathChars(home)) {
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
  if (rawText.includes("\0")) {
    return { ok: false, reason: "file contains NUL byte" };
  }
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

  const lines = rawText.replaceAll("\r\n", "\n").replaceAll("\r", "\n").split("\n");
  for (const line of lines) {
    if (line.startsWith("## ")) {
      const flushError = flush();
      if (flushError !== null) return { ok: false, reason: flushError };
      const slotName = line.slice(3).trim();
      if (!isRuntimePromptSlot(slotName)) {
        return { ok: false, reason: `unknown slot heading "${slotName}"` };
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

function buildResultFromBytes(
  filePath: string,
  fstat: NodeFS.BigIntStats,
  bytes: Buffer,
): LoadedRuntimePrompts {
  const identity: PromptFileIdentity = {
    dev: fstat.dev,
    ino: fstat.ino,
    size: fstat.size,
    mtimeNs: fstat.mtimeNs,
    ctimeNs: fstat.ctimeNs,
    sha256: NodeCrypto.createHash("sha256").update(bytes).digest("hex"),
  };
  const cached = lookupCache(filePath, identity);
  if (cached !== null) {
    return cached;
  }
  if (bytes.includes(0)) {
    const res = fallbackResult("file contains NUL byte", filePath);
    rememberCache(filePath, identity, res);
    return res;
  }
  const parsed = parseRuntimePromptsMarkdown(bytes.toString("utf8"));
  if (!parsed.ok) {
    const res = fallbackResult(parsed.reason, filePath);
    rememberCache(filePath, identity, res);
    return res;
  }
  const merged = { ...BUILTIN_RUNTIME_PROMPTS, ...parsed.slots };
  const res: LoadedRuntimePrompts = {
    slots: merged,
    source: "file",
    path: filePath,
  };
  rememberCache(filePath, identity, res);
  return res;
}

function validateOpenedStat(fstat: NodeFS.BigIntStats): string | null {
  if (!fstat.isFile()) return "target is not a regular file";
  if (!ownedNotGroupOrWorldWritable(fstat)) {
    return "file must be owned by current user and not group- or world-writable";
  }
  if (fstat.size > BigInt(MAX_PROMPTS_FILE_BYTES)) {
    return `file size ${fstat.size.toString()}B exceeds ${MAX_PROMPTS_FILE_BYTES}B limit`;
  }
  return null;
}

const OPEN_FLAGS =
  NodeFS.constants.O_RDONLY |
  (NodeFS.constants.O_NOFOLLOW ?? 0) |
  (NodeFS.constants.O_NONBLOCK ?? 0);

/** Async hot-reloading reader with O_NOFOLLOW|O_NONBLOCK security and dev+ino+size+mtime+ctime+sha256 cache. */
export async function loadRuntimePrompts(
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<LoadedRuntimePrompts> {
  const resolved = resolveRuntimePromptsPath(env);
  if (resolved.kind === "none") {
    return { slots: BUILTIN_RUNTIME_PROMPTS, source: "builtin" };
  }
  if (resolved.kind === "invalid") {
    return fallbackResult(resolved.reason);
  }
  const filePath = resolved.path;
  let handle: NodeFSP.FileHandle;
  try {
    handle = await NodeFSP.open(filePath, OPEN_FLAGS);
  } catch (error) {
    promptCache.delete(filePath);
    if (isErrno(error, "ENOENT")) {
      return resolved.explicit
        ? fallbackResult("configured file does not exist", filePath)
        : { slots: BUILTIN_RUNTIME_PROMPTS, source: "builtin", path: filePath };
    }
    if (isErrno(error, "ELOOP")) {
      return fallbackResult("symlinks are forbidden (O_NOFOLLOW)", filePath);
    }
    return fallbackResult(
      `unable to open file (${error instanceof Error ? error.message : String(error)})`,
      filePath,
    );
  }
  try {
    const fstat = await handle.stat({ bigint: true });
    const statError = validateOpenedStat(fstat);
    if (statError !== null) {
      promptCache.delete(filePath);
      return fallbackResult(statError, filePath);
    }
    const bytes = await handle.readFile();
    if (fstat.size !== BigInt(bytes.length)) {
      promptCache.delete(filePath);
      return fallbackResult("file size changed during read", filePath);
    }
    return buildResultFromBytes(filePath, fstat, bytes);
  } catch (error) {
    promptCache.delete(filePath);
    return fallbackResult(
      `unable to read file (${error instanceof Error ? error.message : String(error)})`,
      filePath,
    );
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/** Sync hot-reloading reader for synchronous adapter hooks, sharing the same security checks and cache. */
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
  let fd: number;
  try {
    fd = NodeFS.openSync(filePath, OPEN_FLAGS);
  } catch (error) {
    promptCache.delete(filePath);
    if (isErrno(error, "ENOENT")) {
      return resolved.explicit
        ? fallbackResult("configured file does not exist", filePath)
        : { slots: BUILTIN_RUNTIME_PROMPTS, source: "builtin", path: filePath };
    }
    if (isErrno(error, "ELOOP")) {
      return fallbackResult("symlinks are forbidden (O_NOFOLLOW)", filePath);
    }
    return fallbackResult(
      `unable to open file (${error instanceof Error ? error.message : String(error)})`,
      filePath,
    );
  }
  try {
    const fstat = NodeFS.fstatSync(fd, { bigint: true });
    const statError = validateOpenedStat(fstat);
    if (statError !== null) {
      promptCache.delete(filePath);
      return fallbackResult(statError, filePath);
    }
    const bytes = NodeFS.readFileSync(fd);
    if (fstat.size !== BigInt(bytes.length)) {
      promptCache.delete(filePath);
      return fallbackResult("file size changed during read", filePath);
    }
    return buildResultFromBytes(filePath, fstat, bytes);
  } catch (error) {
    promptCache.delete(filePath);
    return fallbackResult(
      `unable to read file (${error instanceof Error ? error.message : String(error)})`,
      filePath,
    );
  } finally {
    try {
      NodeFS.closeSync(fd);
    } catch {
      // Ignore close error on already-closed descriptor.
    }
  }
}

export async function resolveRuntimePromptSlot(
  slot: RuntimePromptSlot,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<ResolvedRuntimePromptSlot> {
  const loaded = await loadRuntimePrompts(env);
  const value = loaded.slots[slot];
  return {
    text: value.length > 0 ? value : undefined,
    source: loaded.source,
    ...(loaded.path === undefined ? {} : { path: loaded.path }),
    ...(loaded.warning === undefined ? {} : { warning: loaded.warning }),
  };
}

export function resolveRuntimePromptSlotSync(
  slot: RuntimePromptSlot,
  env: Readonly<Record<string, string | undefined>> = process.env,
): ResolvedRuntimePromptSlot {
  const loaded = loadRuntimePromptsSync(env);
  const value = loaded.slots[slot];
  return {
    text: value.length > 0 ? value : undefined,
    source: loaded.source,
    ...(loaded.path === undefined ? {} : { path: loaded.path }),
    ...(loaded.warning === undefined ? {} : { warning: loaded.warning }),
  };
}

/**
 * Resolves a scheduled task prompt that starts with `[slot:<slot>]` or `#<slot>` (whitelisted
 * slots only) at wakeup time. Unmarked prompts or unknown slot names are returned untouched for
 * 100% backwards compatibility.
 */
export async function resolveScheduledTaskPrompt(
  prompt: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<ResolvedScheduledTaskPrompt> {
  const match = SCHEDULED_SLOT_MARKER_RE.exec(prompt);
  if (match === null) {
    return { matched: false, disabled: false, prompt };
  }
  const candidateSlot = match[1] ?? match[2];
  if (candidateSlot === undefined || !isRuntimePromptSlot(candidateSlot)) {
    return { matched: false, disabled: false, prompt };
  }
  const remainder = (match[3] ?? "").trim();
  const resolved = await resolveRuntimePromptSlot(candidateSlot, env);
  if (resolved.text === undefined) {
    return {
      matched: true,
      slot: candidateSlot,
      disabled: true,
      prompt: "",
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
    source: resolved.source,
    ...(resolved.path === undefined ? {} : { path: resolved.path }),
    ...(resolved.warning === undefined ? {} : { warning: resolved.warning }),
  };
}

/** @internal Exposed for tests that reset process-local cache/warning deduplication state. */
export function clearRuntimePromptsCacheForTests(): void {
  promptCache.clear();
  lastLoggedWarningByPath.clear();
}
