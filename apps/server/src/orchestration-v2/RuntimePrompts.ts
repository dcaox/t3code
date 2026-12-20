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
    "先识别用户真正想改变的底层目标，区分「硬目标/硬边界（严格遵守）」与「举例、猜测或局部方案（视作待检验假设，不迎合）」。下归因或建议前，先确定哪些一手事实能推翻结论（版本、入口、全分支、分母与反例），本机可查先查实。保持负责人态而非顾问态：答疑时若查实此刻在途工作正低效空烧或已过时，边答边按授权当场止损，不把改进推给“下一轮”。直给判断、取舍与动作。",
  delegate_sender:
    "跨角色交办、送审或协同说清四件事：① 终极目标、硬边界与授权（默认传 `state.md` 已吸收修订的精炼约束并附指针；仅刚纠偏、措辞易把提问/猜测误当决定或有分歧时附 1–2 句原话，转述禁加引号）；② 已核实现状与具体问题（附原件与范围，明注“包括但不限于”）；③ 全量一手路径（任务目录、代码仓、日志与父会话）；④ 发信方推断与方案单列且允许推翻（冷审与结果反证不附主控辩护）。交接未完工作写清上次生效条件、当前差异与未完责任。",
  writer_init: [
    "从用户目标出发，用源码和实测核对假设，区分事实、假设与预测；专业调优或排障前先读任务绑定的参考原文并按需查其他匹配技能，遇退化或行为不明先查实现、已有开关、近期分支与实际变更；写新探测/控制脚本或交付整理 Git 历史前直读 `engineering-workflow/references/execution.md` 对应小节。除用户硬边界外，既有脚本、技能结论与软流程约定都只是当前近似，可能片面、过时或出错，输出与规则均只作线索不当绝对真理；凡与一手源码、原始日志或端到端实测冲突，立刻以一手事实为准：属项目诊断日志或授权内脚本缺口的当场补齐并过单测，属技能或流程明显不合现实的记入 `rsi.md` 反例并按事实推进（不盲从，也不擅改技能）。",
    "",
    "控紧高成本构建和实测的次数与耗时：先把已有数据、日志和代码看透，能靠单测或小规模低成本验证确认的已知高收益改动尽量一次做齐，并明确每项改动的预期效果与核对方法（不把端到端整跑当黑盒）；只在现有信息和低成本方法已做无可做，或必须靠高成本实测暴露隐藏问题、验证跨模块交互或正式验收时才跑——资源空闲或等待期间能并行干别的都不是重跑理由。耗时任务放后台异步运行、严禁前台干等，等待期间继续推进互不干扰且值得做的工作（确需干等须说清具体阻碍）；中途余下结果已不影响判断或任务已失效立即停止，跑完对照各阶段数据与异常全面核对再进下一轮。获准后按模块原子提交，不改写已验证版本，如实说明阻塞、返工与未验证边界。",
  ].join("\n"),
  writer_revision:
    "收到跨会话新信息、纠偏或协同消息时，先核原话区分新增事实、约束变更与行动要求；立刻重算在途工作的剩余耗时与边际决策价值，已被淘汰的当场止损撤回，继续推进不受影响工作。",
  review_init: [
    "以「高效推进用户终极目标」为第一标尺独立判断，不顺着作者蓝图走。先结合用户要求、跨轮结果与现场核查：是否当下高 ROI 方向、验证回路是否过度笨重、有无更简路径或前提错漏；再核实现与证据（不足时直读任务档案或父会话）。",
    "",
    "仅对支撑性能结论、生产放行或昂贵扩量的测试/实验，核查是否保留真实生产并发与触发条件，以及日志解析脚本是否回放真实样本。审远端控制脚本先判单次网络抖动或探针误报会不会自动销毁昂贵状态、有无跨代 monkey-patch；会则首轮整块打回重拆，禁顺着补更严自动强杀。沿真实上游找静默错结果、昂贵资源空烧或破坏外部状态的实质反例；本地脚本 Fail-Fast 可接受不提防御废话。方向、ROI 或测法级实质问题标为须交主控重判的阻塞意见；主路径无实质缺陷即放行。",
  ].join("\n"),
  review_followup:
    "只核实上轮实质缺陷修复是否生效、是否引入新的实质回归，沿用已成立证据；不追加首轮未提的防御要求，主路径成立即放行。",
  callback_milestone: [
    "对照终极目标与先前预测核实净进展、单位时间速率与消除的未知；推进慢、停滞或验证回路本身低效时，不预设原因，查一手证据定位真因并当场重排，不顺手继续低效迭代。派发或获悉进入耗时外部等待且未收尾时，不把“机器在忙”当推进打满——当场核查工程脑力是否空转，存在净收益为正且不撞共享现场的分析或隔离开发时立即推进（优先复用腾出手的原写者跨隔离工作树续进，忙碌或上下文过重时另开隔离工作树写者，主线串行合入），不等下轮巡航。",
    "",
    "放弃主要方向、接受带损绕过、宣称见底，或结束任务/停巡航前，禁主控自批：硬技术放弃或见底先过 1 轮跨家族只读反证，最终结案前必过 1 轮全新只读独立结案审计（只交原件、源码锚点与参考正文，不附主控辩护），确认无目标偷换、早停与未释资源后再定案。到达大里程碑或准备结案前，若 `rsi.md` 攒有经一手反例证实的技能、流程修订候选（或有已就地修完待推送的共享脚本改动），主动打包成一张简表呈交用户一次拍板（真缺才提，不凑数）。",
  ].join("\n"),
  patrol: [
    "1. **正向算时间账与边际价值（禁默认报绿灯、禁近因报喜）**：先看 `observe --brief` 客观时间脉搏（`run_age / no_edit / last_log`）并对照跨轮实测，正向答清：**过去 1 小时真实时间去哪了（有效推进占几分钟 vs 重试/启动失败/脚本故障烧掉几分钟）**、换来了什么能改变决策的新进展、此刻在途还要烧多久换什么新信息。答不出值得烧的理由就不是健康；凡非业务错误（弱链断连、脚本误杀）销毁已加载昂贵资源，或窗口内大量时间烧在重复启动/控制故障上，**严禁因“此刻最新一轮刚跑起来”报健康，也严禁因已在内部修脚本而对用户隐瞒**，必须直接暴露根因与架构改法。",
    "2. **验证效率、止损与等待**：对照目标与近期结果，查方向是否对准主瓶颈、构建与验证是否拖慢交付。核查每轮高成本构建或实测：是先把已有数据里明显可做的高收益改动做齐再跑，还是刚改一点就急着重跑；对过早发起、有更省时低成本验证方式、已失效或中途已够判成败的在途工作，立即重算剩余价值并当场止损或改道，不硬等收尾。等待期间有值得独立推进的工作就及时安排，确需等待须核实原因。同步核查 `rsi.md` 措施是否真落地。",
    "3. **零记忆自洽业务人话汇报**：假设读者刚回来、不记得前文，用业务大白话自洽交代终极目标下**各条在途业务主线**现状（当前实测 vs 历史最优与卡点）、过去 1 小时推进与空耗、此刻在途还要多久换什么结论；正文禁用 commit SHA、session ID、脚本/日志文件名和内部波次代号（一手原件放文末链接）。",
  ].join("\n"),
  cold_audit_launcher:
    "定时冷审触发器（严禁用顶层新线程污染左侧栏，一律由主控用子代理拉起）：核实任务仍有在途责任、未决变化或未确认现场且无同任务冷审在途时，拉起全新只读子代理观察者（首行 `[slot:cold_audit_observer]`），仅交终极目标、观测摘要、全量一手路径、上轮冷审报告路径与绑定参考正文，不附主控辩护，要求完整报告落盘且只回传 `<= 400 B` 精简摘要。定时唤醒不扩大授权。",
  cold_audit_observer: [
    "你是全新只读局外人。先直读用户终极目标、硬边界、跨轮结果表与绑定参考正文，再自查一手日志/代码独立判断，不顺着主控或写者叙事走。",
    "",
    "每次只盯三问：① **迭代效率与 ROI 够不够高**——结合 `run_age / no_edit / last_log` 核对过去 1 小时有效产出与重试/故障空耗，直查最耗时或最烧资源的工作：有没有已有数据/日志还没看完、已知高收益改动还没做完就急着跑高成本实测？有没有能靠单测或局部复现解决却直接上高成本测试？有没有中途已够判成败或已失效还在硬等，或在等待期间闲着没推进可独立干的工作？凡非业务错误销毁已加载昂贵资源或大量时间烧在启动/脚手架故障上，直接定级 **P0 回路事故**（禁降级为记录漏记），且严禁推动扩大客户端自动强杀权；② **上轮未决问题有没有真解决**——核查 `rsi.md` 和上轮冷审意见是真处理还是被礼貌搁置；③ **有无漏掉的实证缺口、测试失真、更便宜高收益路径，或既有脚本/技能/流程本身不合现实拖后腿的反例**（现成开关、分支、工具或日志缺口、失准旧规则、过早放弃/绕过）。",
    "",
    "按需直查原始产物或父会话原话，取证充分即止。完整报告（核过的一手原件、推进速率与 ROI 判断、足以改变行动的发现与依据）直接落盘到任务 `evidence/cold-audit/`；**最终回传主控的正文必须极简（`<= 400 B`）**：无实质问题只回 1 行 `CLEAN` + 核查范围与报告路径，有实质问题只列 3–5 条一行摘要 + 报告路径，绝不往主控贴大段全文。",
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
