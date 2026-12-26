import type { ServerProviderSkill } from "@t3tools/contracts/server";
import { isSkillDisabled } from "@t3tools/shared/agentTools";

// Match `$skill` preceded by start/whitespace/CJK/opening punctuation and followed by
// whitespace, end-of-string, or sentence punctuation (never `/` or identifier chars like `$HOME/cache`).
const ANTIGRAVITY_SKILL_MENTION_PATTERN =
  /(^|[\s([{"'（【「《，。！？；：、\u4e00-\u9fff])\$(?![0-9][0-9_]*(?:[kKmMbBtT]|[eE][0-9]+)?(?:[\s.,!?;:)\]}"'，。！？；：、）》」】\u4e00-\u9fff]|$))(?=[a-zA-Z0-9:_-]*[a-zA-Z])([a-zA-Z0-9][a-zA-Z0-9:_-]*)(?=$|[\s.,!?;:)\]}"'，。！？；：、）》」】\u4e00-\u9fff])/gu;

export type AntigravitySkillTarget = Pick<ServerProviderSkill, "name" | "path" | "enabled">;

export interface AntigravitySkillDispatch {
  readonly text: string;
  readonly invokedPaths: ReadonlyArray<string>;
}

/**
 * Mask fenced code blocks and inline code spans with spaces of equal length so
 * `$skill` tokens inside code examples are ignored without shifting indices.
 */
function maskCodeRegions(input: string): string {
  const chars = [...input];
  let i = 0;
  while (i < chars.length) {
    // Fenced code block (``` or ~~~) at start of line
    const atLineStart = i === 0 || chars[i - 1] === "\n";
    if (atLineStart) {
      const indent = i;
      while (i - indent < 3 && chars[i] === " ") i += 1;
    }
    if (atLineStart && (chars[i] === "`" || chars[i] === "~")) {
      const fenceChar = chars[i];
      let fenceLen = 0;
      while (i + fenceLen < chars.length && chars[i + fenceLen] === fenceChar) {
        fenceLen += 1;
      }
      if (fenceLen >= 3) {
        const start = i;
        i += fenceLen;
        while (i < chars.length) {
          if (chars[i - 1] === "\n") {
            const indent = i;
            while (i - indent < 3 && chars[i] === " ") i += 1;
            let closeLen = 0;
            while (i + closeLen < chars.length && chars[i + closeLen] === fenceChar) {
              closeLen += 1;
            }
            if (closeLen >= fenceLen) {
              let end = i + closeLen;
              while (end < chars.length && /[ \t\r]/.test(chars[end]!)) end += 1;
              if (end === chars.length || chars[end] === "\n") {
                i = end;
                break;
              }
            }
          }
          i += 1;
        }
        for (let k = start; k < i; k += 1) {
          if (chars[k] !== "\n") chars[k] = " ";
        }
        continue;
      }
    }
    // Inline code span (`...`)
    if (chars[i] === "`") {
      let tickLen = 0;
      while (i + tickLen < chars.length && chars[i + tickLen] === "`") {
        tickLen += 1;
      }
      const start = i;
      let j = i + tickLen;
      let foundClose = false;
      while (j < chars.length) {
        if (chars[j] === "`") {
          let closeLen = 0;
          while (j + closeLen < chars.length && chars[j + closeLen] === "`") {
            closeLen += 1;
          }
          if (closeLen === tickLen) {
            j += closeLen;
            foundClose = true;
            break;
          }
          j += closeLen;
          continue;
        }
        j += 1;
      }
      if (foundClose) {
        for (let k = start; k < j; k += 1) {
          if (chars[k] !== "\n") chars[k] = " ";
        }
        i = j;
        continue;
      }
      i += tickLen;
      continue;
    }
    i += 1;
  }
  return chars.join("");
}

/**
 * Resolve explicit `$skill` mentions from the user-authored portion of a prompt or steer
 * and append concise file references (never inlining full `SKILL.md` contents into history).
 */
export function planAntigravitySkillDispatch(
  prompt: string,
  skills: ReadonlyMap<string, AntigravitySkillTarget>,
  options?: {
    /** Leading characters belonging to inline handoff context, not the user's words. */
    readonly mentionsFrom?: number;
    readonly disabledSkills?: ReadonlyArray<string>;
  },
): AntigravitySkillDispatch | undefined {
  const authored = prompt.slice(options?.mentionsFrom ?? 0);
  if (authored.trimStart().startsWith("/")) {
    return undefined;
  }
  const disabledSkills = options?.disabledSkills;
  const masked = maskCodeRegions(authored);

  const seenNames = new Set<string>();
  const seenPaths = new Set<string>();
  const resolved: Array<{ readonly name: string; readonly path: string }> = [];

  for (const match of masked.matchAll(ANTIGRAVITY_SKILL_MENTION_PATTERN)) {
    const name = (match[2] ?? "").replace(/:$/, "");
    if (isSkillDisabled(disabledSkills ?? [], name)) continue;
    const skill = skills.get(name);
    if (!skill || skill.enabled === false) continue;
    if (seenNames.has(skill.name) || seenPaths.has(skill.path)) continue;
    seenNames.add(skill.name);
    seenPaths.add(skill.path);
    resolved.push({ name: skill.name, path: skill.path });
  }

  if (resolved.length === 0) {
    return undefined;
  }

  const lines = resolved.map((item) => `- ${item.name}: ${item.path}`);
  const referenceBlock = [
    "[Explicitly invoked skills: read and follow the exact `SKILL.md` file(s) below before acting.]",
    ...lines,
  ].join("\n");

  return {
    text: `${prompt.trimEnd()}\n\n${referenceBlock}`,
    invokedPaths: resolved.map((item) => item.path),
  };
}
