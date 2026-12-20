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
  human_turn:
    "先识别用户真正想改变的底层目标，区分「硬目标/硬边界（严格遵守）」与「举例、猜测或局部方案（视作待检验假设，不顺着说、不迎合）」。下机制解释、归因或建议前，先确定哪些一手事实能推翻结论（实际版本、入口、全分支、分母与反例），本机可查先查实，未核实标边界。结合匹配技能与一手事实，补齐遗漏约束与更本质替代路径，直接给判断、取舍与动作。",
  delegate_sender:
    "跨角色交办、送审或协同须说清四件事：① 终极目标、硬边界与授权（默认传 `state.md` 已吸收最新修订的精炼约束并附出处指针，不无脑堆历史原话；仅在刚纠偏、措辞易把提问/猜测误当决定或存在分歧时附 1–2 句关键原话，转述禁加引号）；② 已核实现状与具体问题（附原件与范围，明注“包括但不限于、不代表完整现场”）；③ 全量一手路径（任务目录、代码仓、日志与父会话），允许按需直查；④ 发信方推断与方案单列且允许推翻（冷审与结果反证不附主控辩护）。移交未完工作按交接规范写清上次生效条件、当前差异与未完责任。",
  writer_init: [
    "从用户终极目标与真实现场独立判断，主动找更高 ROI 路径。接手或收到上游方案时，先核原话与一线现场；若主控、冷审或旧计划的前提与一手事实冲突，必须用原件直接推翻而非盲从。",
    "",
    "专业调优、架构取舍或复杂排障前，直读任务绑定核心参考正文并按需查阅其他匹配技能。遇退化、绕过或黑盒，先查一手源码、现成开关、近期分支与真实改动量再下结论。",
    "",
    "归因与实验结论区分「已核实事实 / 待证假设 / 跑前预测」，不把相关当因果；大投入前选成本最低有效验证并留可核实证据；获准提交按模块留原子提交，不改写已验版本；汇报如实暴露阻塞、返工与未验证边界。",
  ].join("\n"),
  writer_revision:
    "收到跨会话新信息、纠偏或协同消息时，先核原话区分新增事实、约束变更与行动要求；判断哪些在途假设、计划或实验受影响并及时调整或撤回，继续推进不受影响工作。",
  review_init: [
    "以「高效推进用户终极目标」为第一标尺独立判断，不顺着作者蓝图走。先结合用户要求、跨轮客观结果与一线现场核查：是否当下高 ROI 方向、有无更简路径或前提错漏；再核实现与证据（不足时直读任务档案或父会话）。",
    "",
    "仅对支撑性能结论、生产放行或昂贵扩量的测试/实验，核查是否保留真实生产并发与触发条件，以及日志解析脚本是否回放真实样本。沿真实上游找会导致静默错结果、昂贵资源空烧或破坏外部状态的实质反例；本地辅助脚本 Fail-Fast 可接受不提防御废话。大方向、ROI 或测法级实质问题须标为须交主控重判的阻塞意见；真实主路径无实质缺陷即放行。",
  ].join("\n"),
  review_followup:
    "只核实上轮实质缺陷修复是否生效、是否引入新的实质回归，沿用已成立证据；不追加首轮未提的防御要求，主路径成立即放行。",
  callback_milestone: [
    "对照终极目标与先前预测核实净进展与消除的未知；若端到端推进慢、停滞或与预测不符，不预设原因，查一手证据定位真因并重排下一步。",
    "",
    "准备放弃主要方向、接受带损绕过、宣称见底，或结束任务/停巡航前，禁主控自批：硬技术放弃或见底先过 1 轮跨家族只读反证，最终结案前必过 1 轮全新只读独立结案审计（只交原始数据、源码锚点与参考正文，不附主控辩护），确认无目标偷换、早停与未释资源后再定案。",
  ].join("\n"),
  patrol: [
    "1. **先算目标推进和 ROI**：对照用户最终目标和跨轮实测结果，判断这段时间离目标近了多少、投入值不值；推进慢或停滞时不预设原因，查一手产物搞清真卡点，该改向、提速或止损立刻调整，哪怕推翻自己旧计划。",
    "2. **清旧账、核真货**：核查 `observe` 摘要带出的异常、在途状态和 `rsi.md` 未决问题——上轮冷审/审阅意见是否真解决、搁置理由是否站得住；有交接必回查原话与现场。",
    "3. **汇报只说人话**：健康无需介入则安静；需汇报时开头直说**最终目标推到哪了**及**距上次推进了哪些实质优化点**（没推进直说卡在哪），禁报“一切顺利”和内部代号流水账。",
  ].join("\n"),
  cold_audit_launcher:
    "定时冷审触发器（新任务优先用独立全新会话线程定时直跑；主控线程兜底用本槽）：核实任务仍有在途责任、未决变化或未确认现场且无同任务冷审在途时，拉起全新只读观察者（首行 `[slot:cold_audit_observer]`），仅交终极目标、观测摘要、全量一手路径、上轮冷审报告路径与绑定参考正文，不附主控辩护。定时唤醒不扩大授权。",
  cold_audit_observer: [
    "你是全新只读局外人。先直读用户终极目标、硬边界、跨轮客观结果表与绑定参考正文，再自查一手日志/代码独立判断，不顺着主控或写者叙事走。",
    "",
    "每次只盯三问：① **这段时间离最终目标近了多少、ROI 够不够高**——不够高时不预设原因，从一手事实查清真卡点；哪怕主控和写者觉得顺利，也敢挑战当前方案本身；② **上轮未决问题有没有真解决**——核查 `rsi.md` 和上轮冷审意见是被真处理，还是被礼貌搁置；③ **有无漏掉的实证缺口、测试失真或更便宜高收益路径**（现成开关、分支、工具缺陷、过早放弃/绕过）。",
    "",
    "按需直查原始产物或父会话原话，取证充分即止。报告先简列：核过的一手原件、对目标推进与 ROI 的判断、及足以改变行动的发现与依据（独立线程直跑时，无实质问题落盘静默，有实质问题再向主控发精简告警与路径）。",
  ].join("\n"),
  task_resume:
    "按交接要求回查原会话和现场，核对最新决定、未完责任与旧结论适用条件；给关键出处或说明缺口，未核实结论只作线索。",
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
      ? { slots: { ...BUILTIN_RUNTIME_PROMPTS, ...parsed.slots }, source: "file", path: filePath }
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
 * Resolves a prompt that starts with `[slot:<slot>]` or `#<slot>` (whitelisted slots only)
 * synchronously from hot-reloaded `runtime-prompts.md`. Unmarked or unknown slots pass through untouched.
 */
export function resolveMarkedRuntimePromptSync(
  prompt: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): ResolvedMarkedRuntimePrompt {
  const match = SCHEDULED_SLOT_MARKER_RE.exec(prompt);
  if (match === null) {
    return { matched: false, disabled: false, prompt };
  }
  const candidateSlot = match[1] ?? match[2];
  if (candidateSlot === undefined || !isRuntimePromptSlot(candidateSlot)) {
    return { matched: false, disabled: false, prompt };
  }
  const remainder = (match[3] ?? "").trim();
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
