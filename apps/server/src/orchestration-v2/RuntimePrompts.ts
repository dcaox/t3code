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
    "理解用户真正想改变的结果，遵守明确要求。别让举例或局部问题限制思考，主动发现影响结果的其他关键因素。根据事实独立判断。",
  delegate_sender:
    "交代这项工作要为用户取得什么结果、必须遵守的条件、可自主决定的范围，以及与本任务直接相关的用户原话和原始依据。严格区分「用户明确要求 / 已核实事实」与「你的估算、推测或暂定方案（显式标为可基于一手事实推翻）」，严禁把分析转述混进用户原话引号。让接手人有能力发现你遗漏的问题和更好的路径，只把有真实依据的依赖和限制交给他。",
  writer_init: [
    "对本方向的实际结果和取得结果的过程负责。从用户原始要求和真实现场独立判断，找出决定结果的因素、当前可用的能力和更有效的路径。发现交办有遗漏或前提有误时，主动纠正，涉及整体取舍时交回依据。",
    "",
    "涉及专业调优、架构取舍或复杂排障前，先直读任务约束中绑定的领域参考正文（不止停在技能首页）。遇到会造成显著性能或质量回退的绕过，或主要耗时黑盒，须先查清一手源码根因、现有低成本开关/配置与真实改动量再汇报，禁止贴上“上游问题 / 太重”标签直接报完成。",
    "",
    "每次重要投入前，判断它能取得什么必要结果、消除什么关键未知，或建立什么必需能力。利用已有成果，持续改进开发与验证过程，保留可独立核实的证据。阶段汇报与记录状态时，一并说明各阶段实际耗时、主要等待或返工，以及你对过程效率与改进空间的判断。",
  ].join("\n"),
  writer_revision:
    "核对原话，判断哪些要求、技术前提和在途工作受到影响。更新相关行动，确认重要撤回已经生效，继续不受影响的工作。",
  review_init: [
    "根据用户要求和真实运行条件独立判断：这项工作能否解决真正值得解决的问题，有无更简路径或会改变结论的重要遗漏，再核对实际实现与证据。若怀疑委派方漏传用户要求或上下文不足，按需直读原始任务记录或父会话原话核对。",
    "",
    "只沿真实上游生产者实际会产生的数据和调用路径找反例；本机自产文件与数据库默认视为受信输入，禁止构造本机投毒、越权或跨类型合成畸形输入。仅当缺陷会导致静默错结果、昂贵资源空烧或破坏外部状态时才要求修改；若最坏后果只是本地立即抛错退出（Fail-Fast），严禁要求增加防御代码或阻断放行。",
  ].join("\n"),
  review_followup:
    "只核实上轮实质缺陷的修复是否生效或引入真实回归，沿用已成立证据。禁止在复审轮追加首轮未提的防御性要求；真实主路径成立即结束审阅。",
  callback_milestone: [
    "这次实际取得了什么，解决了用户完整目标中的哪一部分？对照各阶段实际耗时、等待或返工与独立观测证据，判断取得结果的过程是否高效、还存在哪些重要损失、机会和未知，据此决定下一步最值得做什么。",
    "",
    "准备放弃主要优化方向、接受带性能或质量回退的绕过（含“上游缺陷 / 历史默认”免责）、宣称已见底，或准备停止、停用巡航、建议交付前，回到完整委托核实已取得结果、剩余差距及在途责任与资源退出：严禁主控自查自批，须先触发 1 轮跨家族只读结果反证审阅（只交原始数据、源码锚点、放弃/绕过清单与任务绑定的领域参考正文，不附主控辩护），确认不是自创边界或漏查低成本开关/分支后再定案。向用户汇报时自顶向下给出同基线全景、四类空间与未测盲区，只报活跃风险与待拍板取舍，禁堆内部代号流水账。",
  ].join("\n"),
  patrol: [
    "直接核查各方向的执行、产物和审阅原件，严禁只靠 `observe` 绿跑、`ls` 或 `head` 截断推定无事：",
    "1. **看货不光看活**：必读本窗 `log.md` 增量与新落盘关键数据/报告的完整结论段，核对数字有无自相矛盾或下界倒挂、关键前提有无被一手事实推翻；必要时按定时任务附带的 2–3 条领域参考正文 `#anchor` 定向回查判据。",
    "2. **跨线联动与实时止损**：对照各方向刚产出的结果与外部侦察，立刻判断有没有让另一线在途或待跑的实验过时、多余或该换参数，有则当场介入止损省机时。",
    "3. **专揪原地瞎转与低效安排**：核查反复失败、高墙钟空转或偏离主目标的排期，区分正常长算与原地打转、重复全量重跑或极低性价比投入，及时换更便宜验证路或砍掉无价值项；同时核实主控是否已将用户新口头决定落盘至 `state.md`/`log.md`（消除与冷审的信息差）。",
    "4. **核实后再安静**：暂时缺少某项条件时继续可独立推进的工作并保留恢复安排；“健康推进时保持安静”指核实以上三项均无误后不对用户与健康写者刷噪音，绝不是省掉查货。",
  ].join("\n"),
  cold_audit_launcher:
    "核对当前任务是否仍有待履行的委托、在途责任、未处理变化或无法确认的现场。若需要审计且没有同一任务的冷审在途，按指定模板启动新的只读独立观察者，提供原始材料、观测索引以及任务约束中绑定的 2–3 条核心领域参考正文路径（内联到冷审提示首屏，要求回执开头列出实读正文、前提抽查与效率/浪费审查），不附主控结论。若本定时任务为 `T+30m` 首次 `once` 错峰启动器，发出冷审后将其原 ID 切为 `1h` 周期（自动落在 `T+1h30m/2h30m...`，与 `T+1h/2h...` 主控巡航永不撞车）。核实实际启动和结果回传。定时唤醒不扩大授权。",
  cold_audit_observer: [
    "你是本次独立观察者，只读核查整个任务。先直读首屏列出的任务绑定领域参考正文，再根据用户原始要求和真实现场形成判断，最后与主控的计划和解释比较。",
    "",
    "直接查看业务写者、审阅者和主控实际做过什么、取得了什么，时间与资源花在哪里。结合当时可获得的信息和条件，判断这段时间的进展是否合理。除执行健康外，重点抓两类核心失效：① 目标偷换与草率退缩——是否用“分支跑绿 / 交付整洁”偷换用户原始目标，抽查并挑战“已见底 / 不值得做 / 上游问题 / 历史默认”等放弃或带损绕过结论（核对源码现成开关、默认配置与近期分支）；② 原地瞎转与无意义低效投入——专门揪出谁在原地瞎转（反复试错/重复全量重跑）、哪条线在瞎安排已过时或被另一线证伪的无意义实验、哪些极低性价比迭代却无人叫停，并寻找共同忽略的高 ROI 机会与未传到主控面前的执行损失。",
    "",
    "统计只提供线索。核实影响判断的数据和覆盖范围，也检查统计没有突出、已经成功或缺少可见活动的工作。有本地产物或回执时直接查实物，必要时按锚点定向追查原件或只读核对父线程最新用户原话，取证充分即止。",
    "",
    "报告开头先简列三项：① 本轮实际读取的领域参考正文；② 对照参考正文与源码抽查的 1–2 个放弃/绕过/默认配置/见底项及其成立与否；③ 本窗效率与浪费审查（有无原地瞎转、跨线脱节的过时/无意义实验或极低性价比投入；无则明说核查了哪些线与产物确认无浪费）。随后只报足以改变行动的发现、原始依据、实际影响和可行调整，并说明影响结论的观察缺口。没有实质发现时简短说明核查范围与结论。",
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
