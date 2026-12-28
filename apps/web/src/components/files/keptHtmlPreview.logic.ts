import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { filePreviewKind } from "@t3tools/shared/filePreview";

import type { RightPanelSurface, ThreadRightPanelState } from "~/rightPanelStore";

/** Each kept HTML preview holds a live sandboxed iframe browsing context, so cap the pool. */
export const KEPT_HTML_PREVIEW_LIMIT = 5;

export interface KeptHtmlPreviewRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface KeptWorkspaceHtmlTarget {
  readonly kind: "workspace";
  readonly key: string;
  readonly threadKey: string;
  readonly surfaceId: string;
  readonly environmentId: EnvironmentId;
  readonly threadRef: ScopedThreadRef;
  readonly draft: boolean;
  readonly absolutePath: string;
  readonly workspaceRoot: string;
  readonly title: string;
  readonly positionKey: string | null;
  readonly workspaceMutationId: string | null;
  readonly refreshRevision: number;
  readonly hideSave: boolean;
  readonly findToggleRequestId?: number | undefined;
}

export interface KeptAttachmentHtmlTarget {
  readonly kind: "attachment";
  readonly key: string;
  readonly threadKey: string;
  readonly surfaceId: string;
  readonly environmentId: EnvironmentId;
  readonly threadRef: ScopedThreadRef;
  readonly attachmentId: string;
  readonly name: string;
  readonly mimeType: string;
  readonly htmlRender: boolean;
  readonly isLocalFile: boolean;
  readonly findToggleRequestId?: number | undefined;
}

export type KeptHtmlPreviewTarget = KeptWorkspaceHtmlTarget | KeptAttachmentHtmlTarget;

export interface KeptHtmlPreviewEntry {
  readonly target: KeptHtmlPreviewTarget;
  readonly owner: symbol | null;
  readonly rect: KeptHtmlPreviewRect | null;
  readonly visible: boolean;
  readonly zIndex: number;
  readonly clipPath: string | null;
  /** Increments on hidden -> shown transitions so workspace HTML checks for external disk edits. */
  readonly activationCount: number;
}

export interface KeptHtmlPreviewPresentation {
  readonly rect: KeptHtmlPreviewRect | null;
  readonly visible: boolean;
  readonly zIndex: number;
  readonly clipPath: string | null;
}

export interface KeptHtmlWrapperStyle {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
  readonly zIndex: number;
  readonly pointerEvents: "auto" | "none";
  readonly visibility: "visible" | "hidden";
  readonly clipPath?: string;
}

const HIDDEN_HTML_PREVIEW_OFFSET = -100_000;
const DEFAULT_PARKED_SIZE = 480;

export function keptHtmlPreviewKey(
  kind: "workspace" | "attachment",
  threadKey: string,
  surfaceId: string,
): string {
  return `html:${kind}:${threadKey}:${surfaceId}`;
}

export function keptHtmlElementId(key: string): string {
  return `kept-html-preview-${encodeURIComponent(key)}`;
}

export function isOpenHtmlTabSurface(surface: RightPanelSurface): boolean {
  if (surface.kind !== "file") return false;
  return (
    filePreviewKind(
      surface.attachment
        ? { name: surface.attachment.name, mimeType: surface.attachment.mimeType }
        : { name: surface.relativePath },
    ) === "html"
  );
}

/**
 * Checks whether a target's HTML tab is still open in its thread and not owned by a pop-out window.
 * Shared by slot claim/reclaim and store pruning so late mounts cannot resurrect closed tabs.
 */
export function isTargetKeepable(
  target: Pick<KeptHtmlPreviewTarget, "threadKey" | "surfaceId">,
  byThreadKey: Readonly<Record<string, ThreadRightPanelState>>,
  excludedThreadKeys?: ReadonlySet<string> | undefined,
): boolean {
  if (excludedThreadKeys?.has(target.threadKey)) return false;
  const surfaces = byThreadKey[target.threadKey]?.surfaces;
  if (!surfaces) return false;
  const open = surfaces.find((surface) => surface.id === target.surfaceId);
  return open !== undefined && isOpenHtmlTabSurface(open);
}

function sameRect(left: KeptHtmlPreviewRect | null, right: KeptHtmlPreviewRect | null): boolean {
  if (left === right) return true;
  if (left === null || right === null) return false;
  return (
    left.x === right.x &&
    left.y === right.y &&
    left.width === right.width &&
    left.height === right.height
  );
}

function sameTarget(left: KeptHtmlPreviewTarget, right: KeptHtmlPreviewTarget): boolean {
  if (left === right) return true;
  if (left.kind !== right.kind) return false;
  if (left.kind === "workspace" && right.kind === "workspace") {
    return (
      left.key === right.key &&
      left.threadKey === right.threadKey &&
      left.surfaceId === right.surfaceId &&
      left.environmentId === right.environmentId &&
      left.threadRef.environmentId === right.threadRef.environmentId &&
      left.threadRef.threadId === right.threadRef.threadId &&
      left.draft === right.draft &&
      left.absolutePath === right.absolutePath &&
      left.workspaceRoot === right.workspaceRoot &&
      left.title === right.title &&
      left.positionKey === right.positionKey &&
      left.workspaceMutationId === right.workspaceMutationId &&
      left.refreshRevision === right.refreshRevision &&
      left.hideSave === right.hideSave &&
      left.findToggleRequestId === right.findToggleRequestId
    );
  }
  if (left.kind === "attachment" && right.kind === "attachment") {
    return (
      left.key === right.key &&
      left.threadKey === right.threadKey &&
      left.surfaceId === right.surfaceId &&
      left.environmentId === right.environmentId &&
      left.threadRef.environmentId === right.threadRef.environmentId &&
      left.threadRef.threadId === right.threadRef.threadId &&
      left.attachmentId === right.attachmentId &&
      left.name === right.name &&
      left.mimeType === right.mimeType &&
      left.htmlRender === right.htmlRender &&
      left.isLocalFile === right.isLocalFile &&
      left.findToggleRequestId === right.findToggleRequestId
    );
  }
  return false;
}

/**
 * Claims or promotes an HTML preview entry to the front of the MRU pool, evicting the least
 * recently viewed entry past `limit`. Returns `entries` itself when nothing changed.
 */
export function claimKeptHtmlEntry(
  entries: ReadonlyArray<KeptHtmlPreviewEntry>,
  target: KeptHtmlPreviewTarget,
  owner: symbol,
  limit = KEPT_HTML_PREVIEW_LIMIT,
): ReadonlyArray<KeptHtmlPreviewEntry> {
  const existingIndex = entries.findIndex((entry) => entry.target.key === target.key);
  const existing = existingIndex >= 0 ? entries[existingIndex] : undefined;
  if (
    existing !== undefined &&
    existingIndex === 0 &&
    existing.owner === owner &&
    sameTarget(existing.target, target)
  ) {
    return entries;
  }

  const workspacePathChanged =
    existing !== undefined &&
    existing.target.kind === "workspace" &&
    target.kind === "workspace" &&
    (existing.target.workspaceRoot !== target.workspaceRoot ||
      existing.target.absolutePath !== target.absolutePath);

  const nextEntry: KeptHtmlPreviewEntry =
    existing === undefined || workspacePathChanged
      ? {
          target,
          owner,
          rect: null,
          visible: false,
          zIndex: existing?.zIndex ?? 20,
          clipPath: null,
          activationCount: 0,
        }
      : {
          ...existing,
          target: sameTarget(existing.target, target) ? existing.target : target,
          owner,
        };

  const rest = existingIndex < 0 ? entries : entries.filter((_, index) => index !== existingIndex);
  return [nextEntry, ...rest].slice(0, limit);
}

/**
 * Presents a kept HTML entry and syncs its latest props, re-claiming when a visible keepable slot
 * recovers from a mid-exit prune. Increments `activationCount` on hidden -> shown transitions.
 */
export function presentOrReclaimKeptHtmlEntry(
  entries: ReadonlyArray<KeptHtmlPreviewEntry>,
  target: KeptHtmlPreviewTarget,
  owner: symbol,
  presentation: KeptHtmlPreviewPresentation,
  isKeepable: boolean,
  limit = KEPT_HTML_PREVIEW_LIMIT,
): ReadonlyArray<KeptHtmlPreviewEntry> {
  const existingIndex = entries.findIndex((entry) => entry.target.key === target.key);
  let baseEntries = entries;
  if (existingIndex < 0) {
    const canPresent =
      presentation.visible &&
      presentation.rect !== null &&
      presentation.rect.width > 0 &&
      presentation.rect.height > 0;
    if (!canPresent || !isKeepable) return entries;
    baseEntries = claimKeptHtmlEntry(entries, target, owner, limit);
  } else {
    const existing = entries[existingIndex]!;
    if (existing.owner !== owner) return entries;
    const workspacePathChanged =
      existing.target.kind === "workspace" &&
      target.kind === "workspace" &&
      (existing.target.workspaceRoot !== target.workspaceRoot ||
        existing.target.absolutePath !== target.absolutePath);
    if (workspacePathChanged) {
      baseEntries = claimKeptHtmlEntry(entries, target, owner, limit);
    }
  }

  const index = baseEntries.findIndex((entry) => entry.target.key === target.key);
  if (index < 0) return baseEntries;
  const current = baseEntries[index]!;
  if (current.owner !== owner) return baseEntries;

  const nextTarget = sameTarget(current.target, target) ? current.target : target;
  const nextRect =
    presentation.rect && presentation.rect.width > 0 && presentation.rect.height > 0
      ? presentation.rect
      : current.rect;
  const nextVisible =
    presentation.visible &&
    presentation.rect !== null &&
    presentation.rect.width > 0 &&
    presentation.rect.height > 0;
  // First show stays at 0 (initial fetch); returning from parked increments to trigger a recheck.
  const returningFromHidden = !current.visible && nextVisible && current.rect !== null;
  const nextActivationCount = returningFromHidden
    ? current.activationCount + 1
    : current.activationCount;

  if (
    current.target === nextTarget &&
    current.visible === nextVisible &&
    current.zIndex === presentation.zIndex &&
    current.clipPath === presentation.clipPath &&
    current.activationCount === nextActivationCount &&
    sameRect(current.rect, nextRect)
  ) {
    return baseEntries;
  }

  const next = [...baseEntries];
  next[index] = {
    ...current,
    target: nextTarget,
    rect: nextRect,
    visible: nextVisible,
    zIndex: presentation.zIndex,
    clipPath: presentation.clipPath,
    activationCount: nextActivationCount,
  };
  return next;
}

/**
 * Parks a kept HTML preview when its slot unmounts (tab switch, thread switch, sheet/inline swap,
 * or source-mode toggle), preserving its last measured box so its iframe does not collapse to 0x0.
 */
export function releaseKeptHtmlEntry(
  entries: ReadonlyArray<KeptHtmlPreviewEntry>,
  key: string,
  owner: symbol,
): ReadonlyArray<KeptHtmlPreviewEntry> {
  const index = entries.findIndex((entry) => entry.target.key === key);
  if (index < 0) return entries;
  const current = entries[index]!;
  if (current.owner !== owner) return entries;
  const next = [...entries];
  next[index] = {
    ...current,
    owner: null,
    visible: false,
    clipPath: null,
  };
  return next;
}

/**
 * Drops any kept HTML preview whose tab closed in any thread, whose thread was deleted, or whose
 * thread moved to a pop-out window. Returns `entries` itself when nothing changed.
 */
export function pruneKeptHtmlEntries(
  entries: ReadonlyArray<KeptHtmlPreviewEntry>,
  byThreadKey: Readonly<Record<string, ThreadRightPanelState>>,
  excludedThreadKeys?: ReadonlySet<string> | undefined,
): ReadonlyArray<KeptHtmlPreviewEntry> {
  if (entries.length === 0) return entries;
  const kept = entries.filter((entry) =>
    isTargetKeepable(entry.target, byThreadKey, excludedThreadKeys),
  );
  return kept.length === entries.length ? entries : kept;
}

export function resolveKeptHtmlWrapperStyle(input: {
  readonly active: boolean;
  readonly rect: KeptHtmlPreviewRect | null;
  readonly zIndex: number;
  readonly clipPath: string | null;
}): KeptHtmlWrapperStyle {
  const { active, rect, zIndex, clipPath } = input;
  if (active && rect) {
    return {
      left: rect.x,
      top: rect.y,
      width: rect.width,
      height: rect.height,
      zIndex,
      pointerEvents: "auto",
      visibility: "visible",
      ...(clipPath ? { clipPath } : {}),
    };
  }
  return {
    left: HIDDEN_HTML_PREVIEW_OFFSET,
    top: HIDDEN_HTML_PREVIEW_OFFSET,
    width: rect?.width ?? DEFAULT_PARKED_SIZE,
    height: rect?.height ?? DEFAULT_PARKED_SIZE,
    zIndex: -1,
    pointerEvents: "none",
    visibility: "hidden",
  };
}
