import {
  parseScopedThreadKey,
  scopedThreadKey,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { create } from "zustand";
import { persist } from "zustand/middleware";

import { useClosedViewStore } from "./closedViewStore";
import { createTabMergedStorage } from "./lib/storage";
import type { LinkedThreadTarget } from "@t3tools/client-runtime/linked-thread";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import {
  decodeLinkedThreadSurface,
  linkedThreadSurface,
  type LinkedThreadSurface,
} from "./linkedThreadSurface";
import type { ThreadPanelPresentation } from "./rightPanelLayout";
import {
  closeEmptyPaneInLayout,
  findLayoutPane,
  findPaneContainingSurface,
  listLayoutPanes,
  moveSurfacesToPaneInLayout,
  nextFocusedPaneId,
  normalizeRightPanelLayoutState,
  replaceSurfaceIdInLayout,
  resizeSplitInLayout,
  resolveRightPanelLayout,
  sanitizePersistedRightPanelLayout,
  splitPaneInLayout,
  splitSurfacesToEdgeInLayout,
  visibleSurfaceIdsOfLayout,
  type RightPanelLayoutNode,
  type RightPanelSplitEdge,
} from "./rightPanelSplitLayout";
import type { ChatFileAttachment } from "./types";

const RIGHT_PANEL_KINDS = [
  "diff",
  "files",
  "file",
  "preview",
  "device",
  "terminal",
  "pull-request",
  "pull-requests",
  "subagents",
  "issue",
  "thread",
  "linked-thread",
  "workflow-run",
] as const;
export type RightPanelKind = (typeof RIGHT_PANEL_KINDS)[number];

export type PullRequestDetailTab = "summary" | "guide" | "timeline" | "code" | "artifacts";

export type FileTabMode = "preview" | "kept";

export interface DeviceTabTarget {
  hostId: string;
  deviceId: string;
  platform: "ios" | "android";
  name: string;
}

export type RightPanelSurface =
  | { id: `browser:${string}`; kind: "preview"; resourceId: string }
  | { id: "browser:new"; kind: "preview"; resourceId: null }
  | { id: "device" | `device:${string}`; kind: "device"; target?: DeviceTabTarget; title?: string }
  | {
      id: `terminal:${string}`;
      kind: "terminal";
      resourceId: string;
      terminalIds: string[];
      activeTerminalId: string;
      splitDirection?: "horizontal" | "vertical";
    }
  | { id: "diff"; kind: "diff" }
  | {
      id: "files";
      kind: "files";
      /** Set when breadcrumbs moved a folder browser up to the workspace root. */
      folderTrail?: string;
    }
  | {
      id: `file:${string}` | `attachment:${string}`;
      kind: "file";
      relativePath: string;
      revealLine: number | null;
      revealRequestId: number;
      tabMode?: "preview";
      attachment?: ChatFileAttachment;
      /** Deepest workspace path retained for navigating back down after moving up. */
      folderTrail?: string;
    }
  | {
      id: `pull-request:${string}`;
      kind: "pull-request";
      /** Cross-environment lists can repeat project ids; thread panels inherit their ref's environment. */
      environmentId?: string;
      projectId: string;
      host?: string;
      repository: string;
      number: number;
      url?: string;
      /** A clicked link waiting for the panel to show where it points; cleared once shown. */
      revealUrl?: string;
      detailTab?: PullRequestDetailTab;
    }
  | { id: "pull-requests"; kind: "pull-requests" }
  | { id: "subagents"; kind: "subagents" }
  /**
   * An issue opened in the issues list's shared panel, or beside a thread. Like `pull-request`,
   * the reference lives in the id so several issues can stay open as peer tabs.
   */
  | {
      id: `issue:${string}`;
      kind: "issue";
      environmentId?: string;
      projectId: string;
      tracker: string;
      host?: string;
      scope: string;
      key: string;
      url?: string;
    }
  /**
   * A thread of the panel's environment shown beside it: a side chat or a subagent. Which one is
   * the thread's own lineage, so the surface only names it.
   */
  | ThreadSurface
  /** A linked environment's thread, read through `viaEnvironmentId`; it has no thread here. */
  | LinkedThreadSurface
  /** A run opened on the Workflows page, titled as the run is for its tab. */
  | {
      id: `workflow-run:${string}`;
      kind: "workflow-run";
      environmentId: string;
      runId: string;
      title: string;
    };

export type ThreadSurface = { id: `thread:${string}`; kind: "thread"; threadId: ThreadId };

const threadSurface = (threadId: ThreadId): ThreadSurface => ({
  id: `thread:${threadId}`,
  kind: "thread",
  threadId,
});

/**
 * A saved thread surface with its id rebuilt, or null when it names no thread. Builds before
 * subagents opened here saved it as `side-chat`.
 */
export function decodeThreadSurface(surface: object): ThreadSurface | null {
  const { kind, threadId } = surface as Record<string, unknown>;
  if ((kind !== "thread" && kind !== "side-chat") || typeof threadId !== "string") return null;
  return threadId === "" ? null : threadSurface(ThreadId.make(threadId));
}

const RIGHT_PANEL_STORAGE_KEY = "t3code:right-panel-state:v2";
const RIGHT_PANEL_STORAGE_VERSION = 18;

export const PULL_REQUESTS_PANEL_REF = scopeThreadRef(
  EnvironmentId.make("pull-requests-panel"),
  ThreadId.make("pull-requests-panel"),
);

/** The issues page's shared panel, with the same fixed sentinel ref as the pull-request list. */
export const ISSUES_PANEL_REF = scopeThreadRef(
  EnvironmentId.make("issues-panel"),
  ThreadId.make("issues-panel"),
);

/**
 * The pull-request, issues and workflows pages' shared panels are session
 * state: reopening the app should show the list, not last session's tabs and detail fetches.
 */
const isPullRequestsPanelKey = (threadKey: string) =>
  threadKey.endsWith(":pull-requests-panel") ||
  threadKey.endsWith(":issues-panel") ||
  threadKey.endsWith(":workflows-panel");

export interface ThreadRightPanelState {
  isOpen: boolean;
  activeSurfaceId: string | null;
  surfaces: RightPanelSurface[];
  layout?: RightPanelLayoutNode;
  focusedPaneId?: string;
  dismissedDeviceSurfaceIds?: string[];
  maximized?: true;
  proactiveDiffTurnId?: RunId;
  proactiveSubagentsKey?: string;
  proactivePullRequestsKey?: string;
}

export interface ThreadPanelVisibility {
  inlineOpen: boolean;
  popoverOpen: boolean;
}

interface RightPanelStoreState {
  byThreadKey: Record<string, ThreadRightPanelState>;
  pendingMaximizeThreadKey: string | null;
  requestMaximize: (ref: ScopedThreadRef) => void;
  consumeMaximizeRequest: (ref: ScopedThreadRef) => boolean;
  threadPanelVisibilityByThreadKey: Record<string, ThreadPanelVisibility>;
  userActionRevisionByThreadKey: Record<string, number>;
  closeRevisionByThreadKey: Record<string, number>;
  /** Panel terminals the server last listed, per thread and terminal manager snapshot. */
  terminalObservationsByThreadKey: Record<string, PanelTerminalObservation>;
  getUserActionRevision: (ref: ScopedThreadRef) => number;
  markUserAction: (ref: ScopedThreadRef) => number;
  /** Refused if the user chose a panel after expectedUserActionRevision was read. */
  openProactive: (
    ref: ScopedThreadRef,
    request:
      | Extract<RightPanelSurface, { kind: "pull-request" }>
      | (Extract<RightPanelSurface, { kind: "pull-requests" }> & { key?: string })
      | {
          kind: "subagents";
          key: string;
          /** The active thread tab shows no composer (read-only, or hidden by a pop-out), so it yields like any other tab. */
          activeThreadYields?: boolean;
        }
      | { kind: "diff"; turnId: RunId },
    expectedUserActionRevision: number,
    activateExisting?: boolean,
  ) => boolean;
  open: (
    ref: ScopedThreadRef,
    kind: Exclude<
      RightPanelKind,
      "file" | "terminal" | "pull-request" | "issue" | "thread" | "linked-thread" | "workflow-run"
    >,
    targetPaneId?: string,
  ) => void;
  /** Opens a side chat or subagent of `ref`'s environment as a tab; `ref` itself has no tab. */
  openThread: (ref: ScopedThreadRef, threadId: ThreadId, targetPaneId?: string) => void;
  /** Opens a thread in a right-panel split pane beside existing surfaces (or focuses it if open). */
  openThreadInSplit: (ref: ScopedThreadRef, threadId: ThreadId, edge?: RightPanelSplitEdge) => void;
  openLinkedThread: (ref: ScopedThreadRef, target: LinkedThreadTarget) => void;
  /** Records the title the linked environment gave, so the tab and a reopened one show it. */
  setLinkedThreadTitle: (ref: ScopedThreadRef, surfaceId: string, title: string) => void;
  openDevice: (
    ref: ScopedThreadRef,
    target: DeviceTabTarget,
    automatic?: boolean,
    targetPaneId?: string,
  ) => void;
  /** Drops a powered-off device's tab from every thread, so an agent can still open it again. */
  closeStoppedDevice: (
    environmentId: string,
    device: Pick<DeviceTabTarget, "hostId" | "deviceId">,
  ) => void;
  renameDevice: (ref: ScopedThreadRef, surfaceId: string, title: string, fallback: string) => void;
  openBrowser: (ref: ScopedThreadRef, tabId: string | null, targetPaneId?: string) => void;
  openFile: (
    ref: ScopedThreadRef,
    relativePath: string,
    line?: number,
    tabMode?: FileTabMode,
    targetPaneId?: string,
  ) => void;
  keepFile: (ref: ScopedThreadRef, relativePath: string) => void;
  /** Drops the file's line reveal once the user dismisses it, only while it is still `revealRequestId`. */
  settleFileReveal: (ref: ScopedThreadRef, relativePath: string, revealRequestId: number) => void;
  /** Moves in place; "" opens the root explorer. folderTrail keeps the return path; keepSource opens beside the source. */
  navigateFolder: (
    ref: ScopedThreadRef,
    surfaceId: string,
    relativePath: string,
    folderTrail: string,
    keepSource?: boolean,
  ) => void;
  openAttachment: (ref: ScopedThreadRef, attachment: ChatFileAttachment) => void;
  openPullRequest: (
    ref: ScopedThreadRef,
    target: {
      environmentId?: string;
      projectId: string;
      host?: string;
      repository: string;
      number: number;
      url?: string;
      /** A clicked link to reveal; reopening a surface passes only its `url`. */
      revealUrl?: string;
      detailTab?: PullRequestDetailTab;
    },
  ) => void;
  openIssue: (ref: ScopedThreadRef, target: IssueSurfaceTarget) => void;
  /**
   * Makes `target` the panel's one tab, in place of the run it held. The panel opens only the
   * first time; after that it stays as the user left it.
   */
  openWorkflowRun: (
    ref: ScopedThreadRef,
    target: { environmentId: string; runId: string; title: string },
  ) => void;
  setPullRequestDetailTab: (
    ref: ScopedThreadRef,
    surfaceId: string,
    detailTab: PullRequestDetailTab,
  ) => void;
  /** Clears the surface's pending link only while it is still `revealUrl`. */
  settlePullRequestReveal: (ref: ScopedThreadRef, surfaceId: string, revealUrl: string) => void;
  openTerminal: (ref: ScopedThreadRef, terminalId: string, targetPaneId?: string) => void;
  splitTerminal: (
    ref: ScopedThreadRef,
    surfaceId: string,
    terminalId: string,
    direction?: "horizontal" | "vertical",
  ) => void;
  activateTerminal: (ref: ScopedThreadRef, surfaceId: string, terminalId: string) => void;
  closeTerminal: (ref: ScopedThreadRef, surfaceId: string, terminalId: string) => void;
  activateSurface: (ref: ScopedThreadRef, surfaceId: string) => void;
  /** Agent-driven activation. Not a user action, so it does not move keyboard focus. */
  revealSurface: (ref: ScopedThreadRef, surfaceId: string) => void;
  focusPane: (ref: ScopedThreadRef, paneId: string) => void;
  focusNextPane: (ref: ScopedThreadRef, delta: 1 | -1) => void;
  splitPane: (ref: ScopedThreadRef, paneId: string, edge: RightPanelSplitEdge) => void;
  splitSurface: (ref: ScopedThreadRef, surfaceId: string, edge: RightPanelSplitEdge) => void;
  splitSurfacesToEdge: (
    ref: ScopedThreadRef,
    surfaceIds: readonly string[],
    targetPaneId: string,
    edge: RightPanelSplitEdge,
  ) => void;
  moveSurfacesToPane: (
    ref: ScopedThreadRef,
    surfaceIds: readonly string[],
    targetPaneId: string,
    targetSurfaceId?: string,
    placement?: "before" | "after",
  ) => void;
  resizeSplit: (ref: ScopedThreadRef, splitId: string, sizes: readonly number[]) => void;
  closePane: (ref: ScopedThreadRef, paneId: string) => void;
  closeSurface: (ref: ScopedThreadRef, surfaceId: string) => void;
  closeSurfaces: (ref: ScopedThreadRef, surfaceIds: readonly string[]) => void;
  closeOtherSurfaces: (ref: ScopedThreadRef, surfaceId: string) => void;
  closeSurfacesToRight: (ref: ScopedThreadRef, surfaceId: string) => void;
  closeAllSurfaces: (ref: ScopedThreadRef) => void;
  moveSurface: (ref: ScopedThreadRef, surfaceId: string, toIndex: number) => void;
  moveSurfaces: (ref: ScopedThreadRef, surfaceIds: readonly string[], targetId: string) => void;
  reconcileBrowserSurfaces: (
    ref: ScopedThreadRef,
    tabIds: readonly string[],
    hiddenTabIds?: ReadonlySet<string>,
    /** For tabs that closed: the tab that opened each one, to return to when it was active. */
    openerTabIds?: ReadonlyMap<string, string>,
  ) => void;
  reconcileFileSurfaces: (ref: ScopedThreadRef, workspaceAvailable: boolean) => void;
  /** Drops panel terminals the server listed before, in the same snapshot, and no longer does. */
  reconcileTerminalSurfaces: (
    ref: ScopedThreadRef,
    serverIds: readonly string[],
    snapshotId: string | symbol,
  ) => void;
  show: (ref: ScopedThreadRef) => void;
  close: (ref: ScopedThreadRef) => void;
  setMaximized: (ref: ScopedThreadRef, maximized: boolean) => void;
  toggleVisibility: (ref: ScopedThreadRef, inPopout?: boolean) => void;
  setThreadPanelOpen: (
    ref: ScopedThreadRef,
    presentation: ThreadPanelPresentation,
    open: boolean,
  ) => void;
  toggleThreadPanel: (ref: ScopedThreadRef, presentation: ThreadPanelPresentation) => void;
  removeThread: (ref: ScopedThreadRef) => void;
}

interface PanelTerminalObservation {
  readonly ids: readonly string[];
  readonly snapshotId: string | symbol;
}

const EMPTY_THREAD_STATE: ThreadRightPanelState = {
  isOpen: false,
  activeSurfaceId: null,
  surfaces: [],
};

const DEFAULT_THREAD_PANEL_VISIBILITY: ThreadPanelVisibility = {
  inlineOpen: true,
  popoverOpen: false,
};

const singletonSurface = (
  kind: Exclude<
    RightPanelKind,
    | "file"
    | "preview"
    | "terminal"
    | "pull-request"
    | "issue"
    | "thread"
    | "linked-thread"
    | "workflow-run"
  >,
): RightPanelSurface => {
  switch (kind) {
    case "diff":
      return { id: "diff", kind };
    case "files":
      return { id: "files", kind };
    case "pull-requests":
      return { id: "pull-requests", kind };
    case "subagents":
      return { id: "subagents", kind };
    case "device":
      return { id: "device", kind };
  }
};

const browserSurface = (tabId: string | null): RightPanelSurface =>
  tabId
    ? { id: `browser:${tabId}`, kind: "preview", resourceId: tabId }
    : { id: "browser:new", kind: "preview", resourceId: null };

type FileSurface = Extract<RightPanelSurface, { kind: "file" }>;

export function isPreviewFileSurface(
  surface: RightPanelSurface,
): surface is FileSurface & { tabMode: "preview" } {
  return (
    surface.kind === "file" && surface.tabMode === "preview" && surface.attachment === undefined
  );
}

// Workspace entry paths use '/', including on Windows.
function normalizeWorkspaceFilePath(requestedPath: string): string {
  return /^[A-Za-z]:\/+$/.test(requestedPath)
    ? requestedPath
    : requestedPath.replace(/\/+$/, "") || requestedPath;
}

const fileSurface = (
  relativePath: string,
  revealLine: number | null,
  revealRequestId: number,
  tabMode?: FileTabMode,
): FileSurface => ({
  id: `file:${relativePath}`,
  kind: "file",
  relativePath,
  revealLine,
  revealRequestId,
  ...(tabMode === "preview" ? { tabMode: "preview" } : {}),
});

const attachmentSurface = (attachment: ChatFileAttachment): RightPanelSurface => ({
  id: `attachment:${attachment.id}`,
  kind: "file",
  relativePath: attachment.name,
  revealLine: null,
  revealRequestId: 0,
  attachment,
});

const terminalSurface = (terminalId: string): RightPanelSurface => ({
  id: `terminal:${terminalId}`,
  kind: "terminal",
  resourceId: terminalId,
  terminalIds: [terminalId],
  activeTerminalId: terminalId,
});

export type PullRequestSurface = Extract<RightPanelSurface, { kind: "pull-request" }>;

export function pullRequestSurfaceId(target: {
  environmentId?: string;
  projectId: string;
  host?: string;
  repository: string;
  number: number;
}): PullRequestSurface["id"] {
  const scope =
    target.environmentId === undefined ? "" : `${encodeURIComponent(target.environmentId)}:`;
  const host = target.host === undefined ? "" : `${encodeURIComponent(target.host.toLowerCase())}:`;
  return `pull-request:${scope}${encodeURIComponent(target.projectId)}:${host}${encodeURIComponent(target.repository)}:${target.number}`;
}

export type IssueSurface = Extract<RightPanelSurface, { kind: "issue" }>;

export interface IssueSurfaceTarget {
  environmentId?: string;
  projectId: string;
  tracker: string;
  host?: string;
  scope: string;
  key: string;
  url?: string;
}

function issueSurfaceId(target: Omit<IssueSurfaceTarget, "url">): IssueSurface["id"] {
  const environment =
    target.environmentId === undefined ? "" : `${encodeURIComponent(target.environmentId)}:`;
  const host = target.host === undefined ? "" : `${encodeURIComponent(target.host.toLowerCase())}:`;
  return `issue:${environment}${encodeURIComponent(target.projectId)}:${target.tracker}:${host}${encodeURIComponent(target.scope.toLowerCase())}:${encodeURIComponent(target.key)}`;
}

function issueSurface(target: IssueSurfaceTarget): IssueSurface {
  return {
    id: issueSurfaceId(target),
    kind: "issue",
    ...(target.environmentId === undefined ? {} : { environmentId: target.environmentId }),
    projectId: target.projectId,
    tracker: target.tracker,
    ...(typeof target.host === "string" ? { host: target.host.toLowerCase() } : {}),
    scope: target.scope,
    key: target.key,
    ...(typeof target.url === "string" ? { url: target.url } : {}),
  };
}

/**
 * A host-less pull request (a legacy thread link, an old saved tab) still names its host in its
 * URL, which need not be the project's: a Source PR in a GitHub checkout is not a GitHub PR.
 */
export function withPullRequestUrlHost<
  T extends { readonly host?: string | undefined; readonly url?: string; readonly number: number },
>(target: T): T {
  if (typeof target.host === "string" || typeof target.url !== "string") return target;
  const link = sourceControlClients.parseChangeRequestUrl(target.url)?.link;
  return link === undefined || link.number !== target.number
    ? target
    : { ...target, host: (link.authority ?? link.host).toLowerCase() };
}

export function pullRequestSurface(target: {
  environmentId?: string;
  projectId: string;
  host?: string;
  repository: string;
  number: number;
  url?: string;
  detailTab?: PullRequestDetailTab;
}): PullRequestSurface {
  return {
    id: pullRequestSurfaceId(target),
    kind: "pull-request",
    ...(target.environmentId === undefined ? {} : { environmentId: target.environmentId }),
    projectId: target.projectId,
    ...(typeof target.host === "string" ? { host: target.host.toLowerCase() } : {}),
    repository: target.repository,
    number: target.number,
    ...(typeof target.url === "string" ? { url: target.url } : {}),
    ...(target.detailTab === undefined ? {} : { detailTab: target.detailTab }),
  };
}

/** A pending link belongs to the click that made it, not to a reload or a reopen. */
const withoutReveal = (surface: RightPanelSurface): RightPanelSurface => {
  if (surface.kind !== "pull-request" || surface.revealUrl === undefined) return surface;
  const { revealUrl: _pending, ...rest } = surface;
  return rest;
};

const deviceSurfaceId = (device: Pick<DeviceTabTarget, "hostId" | "deviceId">) =>
  `device:${encodeURIComponent(device.hostId)}:${encodeURIComponent(device.deviceId)}` as const;

const upsertSurface = (
  current: ThreadRightPanelState,
  surface: RightPanelSurface,
  activate = true,
  targetPaneId?: string,
): ThreadRightPanelState => {
  const alreadyPresent = current.surfaces.some((entry) => entry.id === surface.id);
  const next: ThreadRightPanelState = {
    ...current,
    isOpen: true,
    surfaces: alreadyPresent ? current.surfaces : [...current.surfaces, surface],
    activeSurfaceId: activate ? surface.id : current.activeSurfaceId,
  };
  return normalizeRightPanelLayoutState(next, {
    preferredTargetPaneId: targetPaneId,
    focusSurfaceId: activate ? surface.id : undefined,
    preserveFocusedLauncher: !activate,
  });
};

const updateThreadStateMap = (
  byThreadKey: Record<string, ThreadRightPanelState>,
  threadKey: string,
  updater: (current: ThreadRightPanelState) => ThreadRightPanelState,
): Record<string, ThreadRightPanelState> => {
  const current = byThreadKey[threadKey] ?? EMPTY_THREAD_STATE;
  const next = updater(current);
  if (
    !next.isOpen &&
    next.activeSurfaceId === null &&
    next.surfaces.length === 0 &&
    next.layout === undefined &&
    next.focusedPaneId === undefined &&
    !next.dismissedDeviceSurfaceIds?.length &&
    next.proactiveDiffTurnId === undefined &&
    next.proactiveSubagentsKey === undefined &&
    next.proactivePullRequestsKey === undefined
  ) {
    if (!(threadKey in byThreadKey)) return byThreadKey;
    const { [threadKey]: _removed, ...rest } = byThreadKey;
    return rest;
  }
  if (next === current) return byThreadKey;
  return { ...byThreadKey, [threadKey]: next };
};

const updateThreadPanelVisibilityMap = (
  byThreadKey: Record<string, ThreadPanelVisibility>,
  threadKey: string,
  updater: (current: ThreadPanelVisibility) => ThreadPanelVisibility,
): Record<string, ThreadPanelVisibility> => {
  const current = byThreadKey[threadKey] ?? DEFAULT_THREAD_PANEL_VISIBILITY;
  const next = updater(current);
  if (next.inlineOpen && !next.popoverOpen) {
    if (!(threadKey in byThreadKey)) return byThreadKey;
    const { [threadKey]: _removed, ...rest } = byThreadKey;
    return rest;
  }
  if (next === current) return byThreadKey;
  return { ...byThreadKey, [threadKey]: next };
};

type RightPanelStoreData = Pick<
  RightPanelStoreState,
  "byThreadKey" | "threadPanelVisibilityByThreadKey"
>;

const updateThread = (
  state: RightPanelStoreData,
  threadKey: string,
  updater: (current: ThreadRightPanelState) => ThreadRightPanelState,
): RightPanelStoreData => {
  const current = state.byThreadKey[threadKey] ?? EMPTY_THREAD_STATE;
  const byThreadKey = updateThreadStateMap(state.byThreadKey, threadKey, updater);
  const next = byThreadKey[threadKey] ?? EMPTY_THREAD_STATE;
  let threadPanelVisibilityByThreadKey = state.threadPanelVisibilityByThreadKey;

  if (!current.isOpen && next.isOpen) {
    threadPanelVisibilityByThreadKey = updateThreadPanelVisibilityMap(
      threadPanelVisibilityByThreadKey,
      threadKey,
      (visibility) => (visibility.popoverOpen ? { ...visibility, popoverOpen: false } : visibility),
    );
  } else if (current.isOpen && !next.isOpen) {
    threadPanelVisibilityByThreadKey = updateThreadPanelVisibilityMap(
      threadPanelVisibilityByThreadKey,
      threadKey,
      (visibility) =>
        visibility.popoverOpen && !visibility.inlineOpen
          ? { ...visibility, inlineOpen: true }
          : visibility,
    );
  }

  return { byThreadKey, threadPanelVisibilityByThreadKey };
};

const automaticUpdate = (
  state: RightPanelStoreState,
  threadKey: string,
  updater: (current: ThreadRightPanelState) => ThreadRightPanelState,
): Partial<RightPanelStoreState> => ({
  ...updateThread(state, threadKey, updater),
});

// A side chat pane has no panel of its own, so its panel actions open in its parent's panel.
const panelHosts = new Map<string, ScopedThreadRef>();

/** Routes `guest`'s panel actions to `host`'s panel until the returned cleanup runs. */
export function hostRightPanel(guest: ScopedThreadRef, host: ScopedThreadRef): () => void {
  const guestKey = scopedThreadKey(guest);
  panelHosts.set(guestKey, host);
  return () => {
    if (panelHosts.get(guestKey) === host) panelHosts.delete(guestKey);
  };
}

/** The thread whose panel shows `ref`'s panel actions, so it also owns their browser tabs. */
export function rightPanelHostRef(ref: ScopedThreadRef): ScopedThreadRef {
  return panelHosts.get(scopedThreadKey(ref)) ?? ref;
}

// A thread shown without its side panel, as in a workflow run, has it on its own page.
const panelPages = new Map<string, () => void>();
let panelPagesShown = 0;
let openingInPlace = false;
let openedPanelPage: (() => void) | undefined;

/**
 * Sends the user to the page with `ref`'s panel, through `show`, when they open something in that
 * panel, until the returned cleanup runs.
 */
export function showPanelOnPage(ref: ScopedThreadRef, show: () => void): () => void {
  const threadKey = scopedThreadKey(ref);
  panelPages.set(threadKey, show);
  panelPagesShown += 1;
  return () => {
    if (panelPages.get(threadKey) === show) panelPages.delete(threadKey);
  };
}

/** Runs a panel open that leaves the user where they are: not their click, or it navigates itself. */
export function openPanelInPlace<T>(open: () => T): T {
  const outer = openingInPlace;
  openingInPlace = true;
  try {
    return open();
  } finally {
    openingInPlace = outer;
  }
}

/**
 * Call when the user starts a panel open that has to wait, and finish it through the result. If a
 * workflow run began showing a thread meanwhile, the open started on the page the user left, so it
 * stays in place.
 */
export function startPanelOpen(): (open: () => void) => void {
  const startedAt = panelPagesShown;
  return (open) => {
    if (startedAt === panelPagesShown) open();
    else openPanelInPlace(open);
  };
}

const userAction = (
  state: RightPanelStoreState,
  guestKey: string,
  updater: (current: ThreadRightPanelState) => ThreadRightPanelState,
  closesView = false,
): Partial<RightPanelStoreState> => {
  const host = panelHosts.get(guestKey);
  const threadKey = host === undefined ? guestKey : scopedThreadKey(host);
  return userActionOnThread(state, threadKey, updater, closesView);
};

const userActionOnThread = (
  state: RightPanelStoreState,
  threadKey: string,
  updater: (current: ThreadRightPanelState) => ThreadRightPanelState,
  closesView: boolean,
): Partial<RightPanelStoreState> => {
  const updated = updateThread(state, threadKey, (current) => {
    const next = updater(current);
    if (next === current) return current;
    const removedDevices = current.surfaces.filter(
      (surface) =>
        surface.kind === "device" && !next.surfaces.some((entry) => entry.id === surface.id),
    );
    if (removedDevices.length === 0) return next;
    return {
      ...next,
      dismissedDeviceSurfaceIds: [
        ...new Set([
          ...(next.dismissedDeviceSurfaceIds ?? []),
          ...removedDevices.map((surface) => surface.id),
        ]),
      ],
    };
  });
  const nextThread = updated.byThreadKey[threadKey] ?? EMPTY_THREAD_STATE;
  if (
    !openingInPlace &&
    !closesView &&
    nextThread.isOpen &&
    updated.byThreadKey[threadKey] !== state.byThreadKey[threadKey]
  ) {
    openedPanelPage = panelPages.get(threadKey);
  }
  const threadPanelVisibilityByThreadKey =
    nextThread.isOpen && !closesView
      ? updateThreadPanelVisibilityMap(
          updated.threadPanelVisibilityByThreadKey,
          threadKey,
          (visibility) =>
            visibility.popoverOpen ? { ...visibility, popoverOpen: false } : visibility,
        )
      : updated.threadPanelVisibilityByThreadKey;
  return {
    byThreadKey: updated.byThreadKey,
    threadPanelVisibilityByThreadKey,
    userActionRevisionByThreadKey: {
      ...state.userActionRevisionByThreadKey,
      [threadKey]: (state.userActionRevisionByThreadKey[threadKey] ?? 0) + 1,
    },
    ...(closesView
      ? {
          closeRevisionByThreadKey: {
            ...state.closeRevisionByThreadKey,
            [threadKey]: (state.closeRevisionByThreadKey[threadKey] ?? 0) + 1,
          },
        }
      : {}),
  };
};

const withoutSurfaces = (
  current: ThreadRightPanelState,
  closing: ReadonlySet<string>,
): ThreadRightPanelState => {
  const surfaces = current.surfaces.filter((surface) => !closing.has(surface.id));
  if (surfaces.length === current.surfaces.length) return current;
  if (current.layout) {
    return normalizeRightPanelLayoutState(
      {
        ...current,
        isOpen: surfaces.length > 0 && current.isOpen,
        surfaces,
      },
      { preserveFocusedLauncher: true },
    );
  }
  let activeSurfaceId = current.activeSurfaceId;
  if (activeSurfaceId !== null && closing.has(activeSurfaceId)) {
    const activeIndex = current.surfaces.findIndex((surface) => surface.id === activeSurfaceId);
    const fallbackIndex = current.surfaces
      .slice(0, activeIndex)
      .filter((surface) => !closing.has(surface.id)).length;
    activeSurfaceId = surfaces[Math.min(fallbackIndex, surfaces.length - 1)]?.id ?? null;
  }
  return {
    ...current,
    isOpen: surfaces.length > 0 && current.isOpen,
    surfaces,
    activeSurfaceId,
  };
};

const withoutTerminal = (
  current: ThreadRightPanelState,
  surfaceId: string,
  terminalId: string,
): ThreadRightPanelState => {
  const surface = current.surfaces.find(
    (entry) => entry.id === surfaceId && entry.kind === "terminal",
  );
  if (!surface || surface.kind !== "terminal") return current;
  const terminalIds = surface.terminalIds.filter((id) => id !== terminalId);
  if (terminalIds.length === 0) {
    return withoutSurfaces(current, new Set([surfaceId]));
  }
  return {
    ...current,
    surfaces: current.surfaces.map((entry) =>
      entry.id === surfaceId && entry.kind === "terminal"
        ? {
            ...entry,
            terminalIds,
            activeTerminalId:
              entry.activeTerminalId === terminalId
                ? terminalIds[
                    Math.min(entry.terminalIds.indexOf(terminalId), terminalIds.length - 1)
                  ]!
                : entry.activeTerminalId,
          }
        : entry,
    ),
  };
};

const activated = (current: ThreadRightPanelState, surfaceId: string): ThreadRightPanelState => {
  if (!current.surfaces.some((surface) => surface.id === surfaceId)) return current;
  if (current.layout) {
    return normalizeRightPanelLayoutState(
      { ...current, isOpen: true, activeSurfaceId: surfaceId },
      { focusSurfaceId: surfaceId },
    );
  }
  return { ...current, isOpen: true, activeSurfaceId: surfaceId };
};

const closeAction = (
  state: RightPanelStoreState,
  threadKey: string,
  updater: (current: ThreadRightPanelState) => ThreadRightPanelState,
): Partial<RightPanelStoreState> => userAction(state, threadKey, updater, true);

function normalizeRevealLine(line: number | undefined): number | null {
  if (line === undefined || !Number.isFinite(line)) return null;
  return Math.max(1, Math.trunc(line));
}

export function migratePersistedRightPanelState(persistedState: unknown): {
  byThreadKey: Record<string, ThreadRightPanelState>;
  threadPanelVisibilityByThreadKey: Record<string, ThreadPanelVisibility>;
  terminalObservationsByThreadKey?: Record<string, PanelTerminalObservation>;
} {
  if (!persistedState || typeof persistedState !== "object") {
    return { byThreadKey: {}, threadPanelVisibilityByThreadKey: {} };
  }
  const byThreadKey =
    "byThreadKey" in persistedState &&
    persistedState.byThreadKey &&
    typeof persistedState.byThreadKey === "object"
      ? Object.fromEntries(
          Object.entries(persistedState.byThreadKey as Record<string, ThreadRightPanelState>)
            .filter(([threadKey]) => !isPullRequestsPanelKey(threadKey))
            .map(([threadKey, threadState]) => {
              const validThreadState =
                threadState && typeof threadState === "object" ? threadState : null;
              const renamedSurfaceIds = new Map<unknown, string>();
              const savedIdOf = new Map<RightPanelSurface, unknown>();
              const migratedSurfaces = Array.isArray(validThreadState?.surfaces)
                ? validThreadState.surfaces.flatMap<RightPanelSurface>((surface) => {
                    if (!surface || typeof surface !== "object") return [];
                    const kind = (surface as { kind?: string }).kind;
                    if (kind === "thread" || kind === "side-chat") {
                      const decoded = decodeThreadSurface(surface);
                      if (decoded !== null && "id" in surface && surface.id !== decoded.id) {
                        renamedSurfaceIds.set(surface.id, decoded.id);
                      }
                      return decoded === null ? [] : [decoded];
                    }
                    // Also drops kinds this build does not know, such as one a newer build saved.
                    if (!(RIGHT_PANEL_KINDS as ReadonlyArray<unknown>).includes(kind)) return [];
                    if (surface.kind === "linked-thread") {
                      const decoded = decodeLinkedThreadSurface(surface);
                      return decoded === null ? [] : [decoded];
                    }
                    if (
                      (surface.kind === "file" || surface.kind === "files") &&
                      "folderTrail" in surface &&
                      typeof surface.folderTrail !== "string"
                    ) {
                      const { folderTrail: _invalid, ...rest } = surface;
                      surface = rest;
                    }
                    if (surface.kind === "file") {
                      const revealLine =
                        typeof surface.revealLine === "number" &&
                        Number.isFinite(surface.revealLine)
                          ? Math.max(1, Math.trunc(surface.revealLine))
                          : null;
                      const revealRequestId =
                        typeof surface.revealRequestId === "number" &&
                        Number.isSafeInteger(surface.revealRequestId) &&
                        surface.revealRequestId >= 0
                          ? surface.revealRequestId
                          : 0;
                      const { tabMode, ...rest } = surface;
                      return [
                        {
                          ...rest,
                          revealLine,
                          revealRequestId,
                          ...(tabMode === "preview" &&
                          rest.attachment === undefined &&
                          typeof rest.id === "string" &&
                          rest.id.startsWith("file:")
                            ? { tabMode: "preview" as const }
                            : {}),
                        },
                      ];
                    }
                    if (surface.kind === "pull-request") {
                      if (
                        typeof surface.projectId !== "string" ||
                        typeof surface.repository !== "string" ||
                        typeof surface.number !== "number" ||
                        !Number.isSafeInteger(surface.number) ||
                        surface.number < 1
                      ) {
                        return [];
                      }
                      const { environmentId, ...rest } = surface;
                      const migrated = pullRequestSurface(
                        withPullRequestUrlHost({
                          ...rest,
                          ...(typeof environmentId === "string" ? { environmentId } : {}),
                        }),
                      );
                      if (migrated.id !== surface.id)
                        renamedSurfaceIds.set(surface.id, migrated.id);
                      savedIdOf.set(migrated, surface.id);
                      return [migrated];
                    }
                    if (surface.kind === "issue") {
                      if (
                        typeof surface.projectId !== "string" ||
                        typeof surface.tracker !== "string" ||
                        typeof surface.scope !== "string" ||
                        typeof surface.key !== "string"
                      ) {
                        return [];
                      }
                      const { environmentId, ...rest } = surface;
                      return [
                        issueSurface({
                          ...rest,
                          ...(typeof environmentId === "string" ? { environmentId } : {}),
                        }),
                      ];
                    }
                    if (surface.kind !== "terminal") return [surface];
                    if (
                      !("resourceId" in surface) ||
                      typeof surface.resourceId !== "string" ||
                      surface.id !== `terminal:${surface.resourceId}`
                    ) {
                      return [];
                    }
                    const terminalIds =
                      "terminalIds" in surface && Array.isArray(surface.terminalIds)
                        ? [
                            ...new Set(
                              surface.terminalIds.filter(
                                (terminalId): terminalId is string =>
                                  typeof terminalId === "string",
                              ),
                            ),
                          ]
                        : [surface.resourceId];
                    const activeTerminalId =
                      "activeTerminalId" in surface &&
                      typeof surface.activeTerminalId === "string" &&
                      terminalIds.includes(surface.activeTerminalId)
                        ? surface.activeTerminalId
                        : (terminalIds[0] ?? surface.resourceId);
                    return [
                      {
                        ...surface,
                        terminalIds: terminalIds.length > 0 ? terminalIds : [surface.resourceId],
                        activeTerminalId,
                      },
                    ];
                  })
                : [];
              const savedActiveSurfaceId = validThreadState?.activeSurfaceId;
              // A host-less tab and a hosted one for the same pull request now share an id; one
              // stays, the saved active one when it is among them.
              const surfacesById = new Map<string, RightPanelSurface>();
              for (const surface of migratedSurfaces) {
                if (
                  !surfacesById.has(surface.id) ||
                  savedIdOf.get(surface) === savedActiveSurfaceId
                )
                  surfacesById.set(surface.id, surface);
              }
              const dedupedSurfaces = [...surfacesById.values()];
              const rawActiveSurfaceId =
                typeof savedActiveSurfaceId === "string" &&
                savedActiveSurfaceId.startsWith("side-chat:")
                  ? `thread:${savedActiveSurfaceId.slice("side-chat:".length)}`
                  : (renamedSurfaceIds.get(savedActiveSurfaceId) ?? savedActiveSurfaceId);
              const persistedActiveSurfaceId = dedupedSurfaces.some(
                (surface) => surface.id === rawActiveSurfaceId,
              )
                ? (rawActiveSurfaceId ?? null)
                : rawActiveSurfaceId === "pull-request"
                  ? (dedupedSurfaces.find((surface) => surface.kind === "pull-request")?.id ?? null)
                  : null;
              const isOpen =
                dedupedSurfaces.length > 0 &&
                (typeof validThreadState?.isOpen === "boolean"
                  ? validThreadState.isOpen
                  : persistedActiveSurfaceId !== null);
              const activeSurfaceId =
                persistedActiveSurfaceId ??
                (isOpen || rawActiveSurfaceId === "agents"
                  ? (dedupedSurfaces[0]?.id ?? null)
                  : null);
              const baseThreadState: ThreadRightPanelState = {
                isOpen,
                surfaces: dedupedSurfaces,
                activeSurfaceId,
                ...(typeof validThreadState?.proactiveDiffTurnId === "string"
                  ? { proactiveDiffTurnId: RunId.make(validThreadState.proactiveDiffTurnId) }
                  : {}),
                ...(typeof validThreadState?.proactiveSubagentsKey === "string"
                  ? { proactiveSubagentsKey: validThreadState.proactiveSubagentsKey }
                  : {}),
                ...(typeof validThreadState?.proactivePullRequestsKey === "string"
                  ? { proactivePullRequestsKey: validThreadState.proactivePullRequestsKey }
                  : {}),
                ...(Array.isArray(validThreadState?.dismissedDeviceSurfaceIds)
                  ? {
                      dismissedDeviceSurfaceIds: validThreadState.dismissedDeviceSurfaceIds.filter(
                        (id): id is string => typeof id === "string",
                      ),
                    }
                  : {}),
                ...(validThreadState?.maximized === true ? { maximized: true as const } : {}),
              };
              const withLayout = sanitizePersistedRightPanelLayout(
                baseThreadState,
                validThreadState?.layout,
                validThreadState?.focusedPaneId,
                renamedSurfaceIds,
              );
              // Keep at most one preview file per pane (active preview preferred).
              const { panes } = resolveRightPanelLayout(withLayout);
              const keptPreviewIds = new Set<string>();
              for (const pane of panes) {
                const panePreviews = pane.surfaceIds.filter((id) => {
                  const candidate = surfacesById.get(id);
                  return candidate !== undefined && isPreviewFileSurface(candidate);
                });
                const preferred =
                  (pane.activeSurfaceId && panePreviews.includes(pane.activeSurfaceId)
                    ? pane.activeSurfaceId
                    : panePreviews[0]) ?? null;
                if (preferred) keptPreviewIds.add(preferred);
              }
              const surfaces = withLayout.surfaces.map((surface) => {
                if (!isPreviewFileSurface(surface) || keptPreviewIds.has(surface.id)) {
                  return surface;
                }
                const { tabMode: _tabMode, ...kept } = surface;
                return kept;
              });
              return [threadKey, { ...withLayout, surfaces }];
            }),
        )
      : {};
  const threadPanelVisibilityByThreadKey =
    "threadPanelVisibilityByThreadKey" in persistedState &&
    persistedState.threadPanelVisibilityByThreadKey &&
    typeof persistedState.threadPanelVisibilityByThreadKey === "object"
      ? Object.fromEntries(
          Object.entries(
            persistedState.threadPanelVisibilityByThreadKey as Record<string, unknown>,
          ).flatMap(([threadKey, value]) => {
            if (!value || typeof value !== "object" || !("inlineOpen" in value)) return [];
            return value.inlineOpen === false
              ? [[threadKey, { inlineOpen: false, popoverOpen: false }]]
              : [];
          }),
        )
      : {};
  const terminalObservationsByThreadKey =
    "terminalObservationsByThreadKey" in persistedState &&
    persistedState.terminalObservationsByThreadKey &&
    typeof persistedState.terminalObservationsByThreadKey === "object"
      ? Object.fromEntries(
          Object.entries(
            persistedState.terminalObservationsByThreadKey as Record<string, unknown>,
          ).flatMap(([threadKey, value]) => {
            if (!value || typeof value !== "object") return [];
            const candidate = value as { ids?: unknown; snapshotId?: unknown };
            if (typeof candidate.snapshotId !== "string" || !Array.isArray(candidate.ids)) {
              return [];
            }
            const ids = candidate.ids.filter((id): id is string => typeof id === "string");
            return ids.length > 0 ? [[threadKey, { ids, snapshotId: candidate.snapshotId }]] : [];
          }),
        )
      : undefined;
  return {
    byThreadKey,
    threadPanelVisibilityByThreadKey,
    ...(terminalObservationsByThreadKey !== undefined ? { terminalObservationsByThreadKey } : {}),
  };
}

// One counter for file tabs and the file dialog: viewers remember handled requests across remounts.
let lastFileRevealRequestId = 0;

export function nextFileRevealRequestId(): number {
  return ++lastFileRevealRequestId;
}

function subagentsKeyIds(key: string | undefined): string[] {
  if (!key) return [];
  return key.split(",").filter((id) => id.length > 0);
}

function subagentsKeyAlreadySeen(seenKey: string | undefined, nextKey: string): boolean {
  const nextIds = subagentsKeyIds(nextKey);
  if (nextIds.length === 0) return true;
  const seenIds = new Set(subagentsKeyIds(seenKey).flatMap((entry) => entry.split("|")));
  // One child's records are `|`-joined; a follow-up adds a record to an entry already offered.
  return nextIds.every((entry) => entry.split("|").some((id) => seenIds.has(id)));
}

function mergeSubagentsKeys(seenKey: string | undefined, nextKey: string): string {
  const merged = new Set(
    [...subagentsKeyIds(seenKey), ...subagentsKeyIds(nextKey)].flatMap((entry) => entry.split("|")),
  );
  return [...merged].sort().join(",");
}

const rightPanelStorage = createTabMergedStorage();

export const useRightPanelStore = create<RightPanelStoreState>()(
  persist(
    (set, get) => ({
      byThreadKey: {},
      pendingMaximizeThreadKey: null,
      requestMaximize: (ref) => set({ pendingMaximizeThreadKey: scopedThreadKey(ref) }),
      consumeMaximizeRequest: (ref) => {
        if (get().pendingMaximizeThreadKey !== scopedThreadKey(ref)) return false;
        set({ pendingMaximizeThreadKey: null });
        return true;
      },
      threadPanelVisibilityByThreadKey: {},
      userActionRevisionByThreadKey: {},
      closeRevisionByThreadKey: {},
      terminalObservationsByThreadKey: {},
      getUserActionRevision: (ref) =>
        get().userActionRevisionByThreadKey[scopedThreadKey(ref)] ?? 0,
      markUserAction: (ref) => {
        const revision = get().getUserActionRevision(ref) + 1;
        set((state) => ({
          userActionRevisionByThreadKey: {
            ...state.userActionRevisionByThreadKey,
            [scopedThreadKey(ref)]: revision,
          },
        }));
        return revision;
      },
      openProactive: (ref, request, expectedUserActionRevision, activateExisting = false) => {
        let opened = false;
        set((state) => {
          const threadKey = scopedThreadKey(ref);
          if (request.kind === "diff") {
            const current = selectThreadRightPanelState(state.byThreadKey, ref);
            if (current.proactiveDiffTurnId === request.turnId) return state;
            const activePanel = selectActiveRightPanel(state.byThreadKey, ref);
            const pullRequestActive =
              activePanel === "pull-request" || activePanel === "pull-requests";
            opened =
              (state.userActionRevisionByThreadKey[threadKey] ?? 0) ===
                expectedUserActionRevision &&
              activePanel !== "diff" &&
              !pullRequestActive;
            // Record the offer even when refused, so a revisit does not retry this turn.
            return automaticUpdate(state, threadKey, (thread) => ({
              ...(opened ? upsertSurface(thread, singletonSurface("diff")) : thread),
              proactiveDiffTurnId: request.turnId,
            }));
          }
          if (request.kind === "subagents") {
            const current = selectThreadRightPanelState(state.byThreadKey, ref);
            if (subagentsKeyAlreadySeen(current.proactiveSubagentsKey, request.key)) {
              // Keep a seen child's new aliases, so it stays seen once its older records drop out.
              const merged = mergeSubagentsKeys(current.proactiveSubagentsKey, request.key);
              if (merged === current.proactiveSubagentsKey) return state;
              return automaticUpdate(state, threadKey, (thread) => ({
                ...thread,
                proactiveSubagentsKey: merged,
              }));
            }
            const alreadyInSurfaces =
              !activateExisting &&
              current.isOpen &&
              current.surfaces.some((entry) => entry.id === "subagents");
            opened =
              (state.userActionRevisionByThreadKey[threadKey] ?? 0) ===
                expectedUserActionRevision && !alreadyInSurfaces;
            // Activating would unmount a side thread's composer mid-keystroke, so the tab joins behind it.
            const activate =
              request.activeThreadYields === true ||
              !current.isOpen ||
              current.surfaces.find((entry) => entry.id === current.activeSurfaceId)?.kind !==
                "thread";
            // Record the union of offered ids even when refused, so an omitted child shrinking the key does not reopen.
            return automaticUpdate(state, threadKey, (thread) => ({
              ...(opened ? upsertSurface(thread, singletonSurface("subagents"), activate) : thread),
              proactiveSubagentsKey: mergeSubagentsKeys(thread.proactiveSubagentsKey, request.key),
            }));
          }
          const current = selectThreadRightPanelState(state.byThreadKey, ref);
          const offerKey =
            request.kind === "pull-requests" ? (request.key ?? request.id) : request.id;
          if (!activateExisting && current.proactivePullRequestsKey === offerKey) return state;
          // Keep an existing PR tab where the user left it when revisiting a thread.
          opened =
            (state.userActionRevisionByThreadKey[threadKey] ?? 0) === expectedUserActionRevision &&
            (activateExisting || !current.surfaces.some((entry) => entry.id === request.id));
          const surface: RightPanelSurface =
            request.kind === "pull-requests" ? { id: request.id, kind: request.kind } : request;
          // Record the offer even when refused, so a revisit does not reopen a closed tab.
          return automaticUpdate(state, threadKey, (thread) => ({
            ...(opened ? upsertSurface(thread, surface) : thread),
            proactivePullRequestsKey: offerKey,
          }));
        });
        return opened;
      },
      open: (ref, kind, targetPaneId) =>
        set((state) =>
          userAction(state, scopedThreadKey(ref), (current) => {
            if (kind === "preview") {
              const existing = current.surfaces.find((surface) => surface.kind === "preview");
              return upsertSurface(current, existing ?? browserSurface(null), true, targetPaneId);
            }
            return upsertSurface(current, singletonSurface(kind), true, targetPaneId);
          }),
        ),
      openDevice: (ref, target, automatic = false, targetPaneId) =>
        set((state) =>
          (automatic ? automaticUpdate : userAction)(state, scopedThreadKey(ref), (current) => {
            const id = deviceSurfaceId(target);
            if (automatic && current.dismissedDeviceSurfaceIds?.includes(id)) return current;
            const surface: RightPanelSurface = { id, kind: "device", target };
            const existing = current.surfaces.find((entry) => entry.id === id);
            const surfaces = existing
              ? current.surfaces.filter((entry) => entry.id !== "device")
              : current.surfaces.map((entry) => (entry.id === "device" ? surface : entry));
            const layout = existing
              ? current.layout
              : replaceSurfaceIdInLayout(current.layout, "device", surface.id);
            return upsertSurface(
              {
                ...current,
                surfaces,
                ...(layout ? { layout } : {}),
                dismissedDeviceSurfaceIds: (current.dismissedDeviceSurfaceIds ?? []).filter(
                  (entry) => entry !== id,
                ),
              },
              existing ?? surface,
              true,
              targetPaneId,
            );
          }),
        ),
      openThread: (ref, threadId, targetPaneId) =>
        set((state) =>
          rightPanelHostRef(ref).threadId === threadId
            ? state
            : userAction(state, scopedThreadKey(ref), (current) =>
                upsertSurface(current, threadSurface(threadId), true, targetPaneId),
              ),
        ),
      openThreadInSplit: (ref, threadId, edge = "right") =>
        set((state) =>
          rightPanelHostRef(ref).threadId === threadId
            ? state
            : userAction(state, scopedThreadKey(ref), (current) => {
                const surface = threadSurface(threadId);
                const resolved = resolveRightPanelLayout(current);
                const existingPane = findPaneContainingSurface(resolved.root, surface.id);
                if (existingPane) {
                  return activated(current, surface.id);
                }
                if (!current.isOpen || current.surfaces.length === 0) {
                  return upsertSurface(current, surface);
                }
                const targetPaneId = resolved.focusedPaneId;
                const withSurface = upsertSurface(current, surface, true, targetPaneId);
                return splitSurfacesToEdgeInLayout(withSurface, [surface.id], targetPaneId, edge);
              }),
        ),
      openLinkedThread: (ref, target) =>
        set((state) =>
          userAction(state, scopedThreadKey(ref), (current) => {
            const surface = linkedThreadSurface(target);
            const next = upsertSurface(current, surface);
            return {
              ...next,
              // A later click may know the title or label an earlier one did not.
              surfaces: next.surfaces.map((entry) =>
                entry.id === surface.id && entry.kind === "linked-thread"
                  ? { ...surface, title: surface.title ?? entry.title }
                  : entry,
              ),
            };
          }),
        ),
      setLinkedThreadTitle: (ref, surfaceId, title) =>
        set((state) => {
          const threadKey = scopedThreadKey(rightPanelHostRef(ref));
          const existing = state.byThreadKey[threadKey]?.surfaces.find(
            (surface) => surface.id === surfaceId,
          );
          if (existing?.kind !== "linked-thread" || existing.title === title) return state;
          return automaticUpdate(state, threadKey, (current) => ({
            ...current,
            surfaces: current.surfaces.map((surface) =>
              surface.id === surfaceId && surface.kind === "linked-thread"
                ? { ...surface, title }
                : surface,
            ),
          }));
        }),
      closeStoppedDevice: (environmentId, device) => {
        const closing = new Set([deviceSurfaceId(device)]);
        set((state) =>
          Object.keys(state.byThreadKey)
            .filter((key) => parseScopedThreadKey(key)?.environmentId === environmentId)
            .reduce<RightPanelStoreData>(
              (next, key) =>
                updateThread(next, key, (current) => withoutSurfaces(current, closing)),
              state,
            ),
        );
      },
      renameDevice: (ref, surfaceId, title, fallback) =>
        set((state) =>
          userAction(state, scopedThreadKey(ref), (current) => ({
            ...current,
            surfaces: current.surfaces.map((surface) =>
              surface.id === surfaceId && surface.kind === "device"
                ? {
                    ...surface,
                    title: title.trim() || surface.target?.name || fallback,
                  }
                : surface,
            ),
          })),
        ),
      openBrowser: (ref, tabId, targetPaneId) =>
        set((state) =>
          userAction(state, scopedThreadKey(ref), (current) => {
            const surface = browserSurface(tabId);
            const withoutPlaceholder = tabId
              ? current.surfaces.filter((entry) => entry.id !== "browser:new")
              : current.surfaces;
            const layout = tabId
              ? replaceSurfaceIdInLayout(current.layout, "browser:new", surface.id)
              : current.layout;
            return upsertSurface(
              {
                ...current,
                surfaces: withoutPlaceholder,
                ...(layout ? { layout } : {}),
              },
              surface,
              true,
              targetPaneId,
            );
          }),
        ),
      openPullRequest: (ref, target) =>
        set((state) =>
          userAction(state, scopedThreadKey(ref), (current) => {
            const surface = pullRequestSurface(target);
            const next = upsertSurface(current, surface);
            const { url, revealUrl } = target;
            if (!url && !revealUrl) return next;
            return {
              ...next,
              surfaces: next.surfaces.map((entry) => {
                if (entry.id !== surface.id || entry.kind !== "pull-request") return entry;
                // A later link replaces one not yet shown.
                const { revealUrl: _previous, ...rest } = entry;
                return { ...rest, ...surface, ...(revealUrl ? { revealUrl } : {}) };
              }),
            };
          }),
        ),
      openIssue: (ref, target) =>
        set((state) =>
          userAction(state, scopedThreadKey(ref), (current) => {
            const surface = issueSurface(target);
            const next = upsertSurface(current, surface);
            return target.url
              ? {
                  ...next,
                  surfaces: next.surfaces.map((entry) =>
                    entry.id === surface.id ? surface : entry,
                  ),
                }
              : next;
          }),
        ),
      openWorkflowRun: (ref, target) =>
        set((state) =>
          automaticUpdate(state, scopedThreadKey(ref), (current) => {
            const surface = {
              id: `workflow-run:${target.environmentId}:${target.runId}`,
              kind: "workflow-run",
              ...target,
            } as const;
            const [shown] = current.surfaces;
            if (
              current.surfaces.length === 1 &&
              shown?.kind === "workflow-run" &&
              shown.id === surface.id &&
              shown.title === surface.title
            ) {
              return current;
            }
            return {
              ...current,
              isOpen: current.isOpen || current.surfaces.length === 0,
              activeSurfaceId: surface.id,
              surfaces: [surface],
            };
          }),
        ),
      setPullRequestDetailTab: (ref, surfaceId, detailTab) =>
        set((state) => {
          const threadKey = scopedThreadKey(ref);
          const existing = state.byThreadKey[threadKey]?.surfaces.find(
            (surface) => surface.id === surfaceId,
          );
          if (existing?.kind !== "pull-request" || (existing.detailTab ?? "summary") === detailTab)
            return state;
          return automaticUpdate(state, threadKey, (current) => ({
            ...current,
            surfaces: current.surfaces.map((surface) =>
              surface.id === surfaceId && surface.kind === "pull-request"
                ? { ...surface, detailTab }
                : surface,
            ),
          }));
        }),
      settlePullRequestReveal: (ref, surfaceId, revealUrl) =>
        set((state) => {
          const threadKey = scopedThreadKey(ref);
          const existing = state.byThreadKey[threadKey]?.surfaces.find(
            (surface) => surface.id === surfaceId,
          );
          if (existing?.kind !== "pull-request" || existing.revealUrl !== revealUrl) return state;
          return automaticUpdate(state, threadKey, (current) => ({
            ...current,
            surfaces: current.surfaces.map((surface) =>
              surface.id === surfaceId ? withoutReveal(surface) : surface,
            ),
          }));
        }),
      openFile: (ref, requestedPath, line, tabMode = "kept", targetPaneId) =>
        set((state) =>
          userAction(state, scopedThreadKey(ref), (current) => {
            if (requestedPath === ".") {
              return upsertSurface(current, singletonSurface("files"), true, targetPaneId);
            }
            const relativePath = normalizeWorkspaceFilePath(requestedPath);
            const resolved = resolveRightPanelLayout(current);
            const effectivePaneId =
              targetPaneId && findLayoutPane(resolved.root, targetPaneId)
                ? targetPaneId
                : resolved.focusedPaneId;
            const targetPane = findLayoutPane(resolved.root, effectivePaneId);
            const targetPaneIds = new Set(targetPane?.surfaceIds ?? []);
            const dropStandaloneFiles = !current.layout || targetPaneIds.has("files");
            const withoutStandaloneExplorer = dropStandaloneFiles
              ? current.surfaces.filter((surface) => surface.kind !== "files")
              : current.surfaces;
            const surfaceId = `file:${relativePath}` as const;
            const existing = withoutStandaloneExplorer.find(
              (surface): surface is FileSurface =>
                surface.id === surfaceId && surface.kind === "file",
            );
            const preview = tabMode === "preview" && (!existing || isPreviewFileSurface(existing));
            const surface = fileSurface(
              relativePath,
              normalizeRevealLine(line),
              nextFileRevealRequestId(),
              preview ? "preview" : "kept",
            );
            const previewTarget = preview
              ? withoutStandaloneExplorer.find(
                  (entry) =>
                    isPreviewFileSurface(entry) && (!current.layout || targetPaneIds.has(entry.id)),
                )
              : undefined;
            const previewIndex = previewTarget
              ? withoutStandaloneExplorer.findIndex((entry) => entry.id === previewTarget.id)
              : -1;
            const nextSurfaces = existing
              ? withoutStandaloneExplorer.map((entry) =>
                  entry.id === surface.id ? surface : entry,
                )
              : previewIndex < 0
                ? [...withoutStandaloneExplorer, surface]
                : withoutStandaloneExplorer.map((entry, index) =>
                    index === previewIndex ? surface : entry,
                  );
            let nextLayout = current.layout;
            if (!existing && nextLayout) {
              if (previewTarget) {
                nextLayout = replaceSurfaceIdInLayout(nextLayout, previewTarget.id, surface.id);
              } else if (dropStandaloneFiles && targetPaneIds.has("files")) {
                nextLayout = replaceSurfaceIdInLayout(nextLayout, "files", surface.id);
              }
            }
            return normalizeRightPanelLayoutState(
              {
                ...current,
                isOpen: true,
                activeSurfaceId: surface.id,
                surfaces: nextSurfaces,
                ...(nextLayout ? { layout: nextLayout } : {}),
              },
              {
                preferredTargetPaneId: effectivePaneId,
                focusSurfaceId: surface.id,
              },
            );
          }),
        ),
      keepFile: (ref, requestedPath) =>
        set((state) => {
          const threadKey = scopedThreadKey(rightPanelHostRef(ref));
          const surfaceId = `file:${normalizeWorkspaceFilePath(requestedPath)}` as const;
          const existing = state.byThreadKey[threadKey]?.surfaces.find(
            (surface): surface is FileSurface & { tabMode: "preview" } =>
              surface.id === surfaceId && isPreviewFileSurface(surface),
          );
          if (!existing) return state;
          const { tabMode: _tabMode, ...kept } = existing;
          return automaticUpdate(state, threadKey, (current) => ({
            ...current,
            surfaces: current.surfaces.map((surface) =>
              surface.id === existing.id ? kept : surface,
            ),
          }));
        }),
      settleFileReveal: (ref, requestedPath, revealRequestId) =>
        set((state) => {
          const threadKey = scopedThreadKey(rightPanelHostRef(ref));
          const surfaceId = `file:${normalizeWorkspaceFilePath(requestedPath)}` as const;
          const existing = state.byThreadKey[threadKey]?.surfaces.find(
            (surface): surface is FileSurface =>
              surface.id === surfaceId && surface.kind === "file",
          );
          if (
            !existing ||
            existing.revealLine === null ||
            existing.revealRequestId !== revealRequestId
          ) {
            return state;
          }
          return automaticUpdate(state, threadKey, (current) => ({
            ...current,
            surfaces: current.surfaces.map((surface) =>
              surface.id === existing.id ? { ...existing, revealLine: null } : surface,
            ),
          }));
        }),
      navigateFolder: (ref, surfaceId, relativePath, folderTrail, keepSource = false) =>
        set((state) =>
          userAction(state, scopedThreadKey(ref), (current) => {
            const index = current.surfaces.findIndex((surface) => surface.id === surfaceId);
            if (index < 0) return current;
            const resolved = resolveRightPanelLayout(current);
            const sourcePane = findPaneContainingSurface(resolved.root, surfaceId);
            const sourcePaneIds = new Set(sourcePane?.surfaceIds ?? []);
            const trail = folderTrail === relativePath ? {} : { folderTrail };
            const target: RightPanelSurface =
              relativePath === ""
                ? { ...singletonSurface("files"), ...trail }
                : { ...fileSurface(relativePath, null, 1), ...trail };
            const source = current.surfaces[index]!;
            const existing = current.surfaces.some(
              (surface, i) => i !== index && surface.id === target.id,
            );
            const surfaces = current.surfaces.flatMap((surface, i) => {
              if (i === index) {
                const kept = keepSource ? [source] : [];
                return existing ? kept : [...kept, target];
              }
              return !existing &&
                target.kind === "file" &&
                surface.kind === "files" &&
                (!current.layout || sourcePaneIds.has(surface.id))
                ? []
                : [surface];
            });
            const nextLayout =
              !keepSource && !existing
                ? replaceSurfaceIdInLayout(current.layout, surfaceId, target.id)
                : current.layout;
            return normalizeRightPanelLayoutState(
              {
                ...current,
                isOpen: true,
                activeSurfaceId: target.id,
                surfaces,
                ...(nextLayout ? { layout: nextLayout } : {}),
              },
              {
                preferredTargetPaneId: sourcePane?.id,
                focusSurfaceId: target.id,
              },
            );
          }),
        ),
      openAttachment: (ref, attachment) =>
        set((state) =>
          userAction(state, scopedThreadKey(ref), (current) => {
            const resolved = resolveRightPanelLayout(current);
            const targetPane = findLayoutPane(resolved.root, resolved.focusedPaneId);
            const dropStandaloneFiles =
              !current.layout || (targetPane?.surfaceIds.includes("files") ?? false);
            const withoutStandaloneExplorer = dropStandaloneFiles
              ? current.surfaces.filter((surface) => surface.kind !== "files")
              : current.surfaces;
            const surface = attachmentSurface(attachment);
            const layout =
              dropStandaloneFiles && current.layout
                ? replaceSurfaceIdInLayout(current.layout, "files", surface.id)
                : current.layout;
            return upsertSurface(
              {
                ...current,
                surfaces: withoutStandaloneExplorer,
                ...(layout ? { layout } : {}),
              },
              surface,
            );
          }),
        ),
      openTerminal: (ref, terminalId, targetPaneId) =>
        set((state) =>
          userAction(state, scopedThreadKey(ref), (current) =>
            upsertSurface(current, terminalSurface(terminalId), true, targetPaneId),
          ),
        ),
      splitTerminal: (ref, surfaceId, terminalId, direction = "horizontal") =>
        set((state) =>
          userAction(state, scopedThreadKey(ref), (current) => ({
            ...current,
            isOpen: true,
            activeSurfaceId: surfaceId,
            surfaces: current.surfaces.map((surface) => {
              if (surface.id !== surfaceId || surface.kind !== "terminal") return surface;
              const { splitDirection: _splitDirection, ...baseSurface } = surface;
              return {
                ...baseSurface,
                terminalIds: surface.terminalIds.includes(terminalId)
                  ? surface.terminalIds
                  : [...surface.terminalIds, terminalId],
                activeTerminalId: terminalId,
                ...(direction === "vertical" ? { splitDirection: "vertical" as const } : {}),
              };
            }),
          })),
        ),
      activateTerminal: (ref, surfaceId, terminalId) =>
        set((state) =>
          userAction(state, scopedThreadKey(ref), (current) => ({
            ...current,
            activeSurfaceId: surfaceId,
            surfaces: current.surfaces.map((surface) =>
              surface.id === surfaceId &&
              surface.kind === "terminal" &&
              surface.terminalIds.includes(terminalId)
                ? { ...surface, activeTerminalId: terminalId }
                : surface,
            ),
          })),
        ),
      closeTerminal: (ref, surfaceId, terminalId) =>
        set((state) =>
          closeAction(state, scopedThreadKey(ref), (current) =>
            withoutTerminal(current, surfaceId, terminalId),
          ),
        ),
      activateSurface: (ref, surfaceId) =>
        set((state) =>
          userAction(state, scopedThreadKey(ref), (current) => activated(current, surfaceId)),
        ),
      revealSurface: (ref, surfaceId) =>
        set((state) =>
          automaticUpdate(state, scopedThreadKey(ref), (current) => activated(current, surfaceId)),
        ),
      focusPane: (ref, paneId) =>
        set((state) =>
          automaticUpdate(state, scopedThreadKey(ref), (current) => {
            if (!current.layout) return current;
            const pane = findLayoutPane(current.layout, paneId);
            if (!pane) return current;
            if (
              current.focusedPaneId === pane.id &&
              current.activeSurfaceId === pane.activeSurfaceId
            ) {
              return current;
            }
            return {
              ...current,
              focusedPaneId: pane.id,
              activeSurfaceId: pane.activeSurfaceId,
            };
          }),
        ),
      focusNextPane: (ref, delta) =>
        set((state) =>
          automaticUpdate(state, scopedThreadKey(ref), (current) => {
            if (!current.layout) return current;
            const resolved = resolveRightPanelLayout(current);
            const targetId = nextFocusedPaneId(resolved.root, resolved.focusedPaneId, delta);
            if (!targetId || targetId === resolved.focusedPaneId) return current;
            const targetPane = findLayoutPane(resolved.root, targetId);
            if (!targetPane) return current;
            return {
              ...current,
              focusedPaneId: targetPane.id,
              activeSurfaceId: targetPane.activeSurfaceId,
            };
          }),
        ),
      splitPane: (ref, paneId, edge) =>
        set((state) =>
          userAction(state, scopedThreadKey(ref), (current) =>
            splitPaneInLayout(current, paneId, edge),
          ),
        ),
      splitSurface: (ref, surfaceId, edge) =>
        set((state) =>
          userAction(state, scopedThreadKey(ref), (current) => {
            const resolved = resolveRightPanelLayout(current);
            const sourcePane = findPaneContainingSurface(resolved.root, surfaceId);
            if (!sourcePane) return current;
            if (sourcePane.surfaceIds.length <= 1) {
              return splitPaneInLayout(current, sourcePane.id, edge);
            }
            return splitSurfacesToEdgeInLayout(current, [surfaceId], sourcePane.id, edge);
          }),
        ),
      splitSurfacesToEdge: (ref, surfaceIds, targetPaneId, edge) =>
        set((state) =>
          userAction(state, scopedThreadKey(ref), (current) =>
            splitSurfacesToEdgeInLayout(current, surfaceIds, targetPaneId, edge),
          ),
        ),
      moveSurfacesToPane: (ref, surfaceIds, targetPaneId, targetSurfaceId, placement) =>
        set((state) =>
          updateThread(state, scopedThreadKey(ref), (current) =>
            moveSurfacesToPaneInLayout(
              current,
              surfaceIds,
              targetPaneId,
              targetSurfaceId,
              placement,
            ),
          ),
        ),
      resizeSplit: (ref, splitId, sizes) =>
        set((state) =>
          automaticUpdate(state, scopedThreadKey(ref), (current) => {
            if (!current.layout) return current;
            const nextLayout = resizeSplitInLayout(current.layout, splitId, sizes);
            return nextLayout === current.layout ? current : { ...current, layout: nextLayout };
          }),
        ),
      closePane: (ref, paneId) =>
        set((state) =>
          userAction(state, scopedThreadKey(ref), (current) =>
            closeEmptyPaneInLayout(current, paneId),
          ),
        ),
      closeSurface: (ref, surfaceId) => get().closeSurfaces(ref, [surfaceId]),
      closeSurfaces: (ref, surfaceIds) => {
        const closing = new Set(surfaceIds);
        set((state) =>
          closeAction(state, scopedThreadKey(ref), (current) => withoutSurfaces(current, closing)),
        );
      },
      closeOtherSurfaces: (ref, surfaceId) =>
        set((state) =>
          closeAction(state, scopedThreadKey(ref), (current) => {
            const surface = current.surfaces.find((entry) => entry.id === surfaceId);
            if (!surface) return current;
            if (current.layout) {
              const pane = findPaneContainingSurface(current.layout, surfaceId);
              if (!pane || pane.surfaceIds.length <= 1) return current;
              const closing = new Set(pane.surfaceIds.filter((id) => id !== surfaceId));
              return withoutSurfaces(current, closing);
            }
            if (current.surfaces.length === 1) return current;
            return {
              ...current,
              isOpen: true,
              surfaces: [surface],
              activeSurfaceId: surface.id,
            };
          }),
        ),
      closeSurfacesToRight: (ref, surfaceId) =>
        set((state) =>
          closeAction(state, scopedThreadKey(ref), (current) => {
            if (current.layout) {
              const pane = findPaneContainingSurface(current.layout, surfaceId);
              if (!pane) return current;
              const index = pane.surfaceIds.indexOf(surfaceId);
              if (index < 0 || index === pane.surfaceIds.length - 1) return current;
              return withoutSurfaces(current, new Set(pane.surfaceIds.slice(index + 1)));
            }
            const index = current.surfaces.findIndex((surface) => surface.id === surfaceId);
            if (index < 0 || index === current.surfaces.length - 1) return current;
            const surfaces = current.surfaces.slice(0, index + 1);
            const activeStillExists = surfaces.some(
              (surface) => surface.id === current.activeSurfaceId,
            );
            return {
              ...current,
              surfaces,
              activeSurfaceId: activeStillExists ? current.activeSurfaceId : surfaceId,
            };
          }),
        ),
      closeAllSurfaces: (ref) =>
        set((state) =>
          closeAction(state, scopedThreadKey(ref), (current) => {
            if (current.surfaces.length === 0 && !current.layout) return current;
            const { layout: _layout, focusedPaneId: _focused, ...rest } = current;
            return { ...rest, isOpen: false, surfaces: [], activeSurfaceId: null };
          }),
        ),
      moveSurface: (ref, surfaceId, toIndex) =>
        set((state) =>
          updateThread(state, scopedThreadKey(ref), (current) => {
            const fromIndex = current.surfaces.findIndex((surface) => surface.id === surfaceId);
            if (fromIndex < 0 || fromIndex === toIndex) return current;
            const surfaces = [...current.surfaces];
            surfaces.splice(toIndex, 0, ...surfaces.splice(fromIndex, 1));
            return { ...current, surfaces };
          }),
        ),
      moveSurfaces: (ref, surfaceIds, targetId) =>
        set((state) =>
          updateThread(state, scopedThreadKey(ref), (current) => {
            const resolved = resolveRightPanelLayout(current);
            const targetPane = findPaneContainingSurface(resolved.root, targetId);
            if (!targetPane) return current;
            return moveSurfacesToPaneInLayout(current, surfaceIds, targetPane.id, targetId);
          }),
        ),
      reconcileBrowserSurfaces: (ref, tabIds, hiddenTabIds, openerTabIds) => {
        const state = get();
        const next = automaticUpdate(state, scopedThreadKey(ref), (current) => {
          const validIds = new Set(tabIds.map((tabId) => `browser:${tabId}`));
          const kept = current.surfaces.filter(
            (surface) =>
              surface.kind !== "preview" ||
              (surface.id !== "browser:new" && validIds.has(surface.id)),
          );
          const knownIds = new Set(kept.map((surface) => surface.id));
          const added = tabIds
            .filter((tabId) => !knownIds.has(`browser:${tabId}`) && !hiddenTabIds?.has(tabId))
            .map((tabId) => browserSurface(tabId));
          if (
            kept.length === current.surfaces.length &&
            added.length === 0 &&
            (current.surfaces.length === 0
              ? current.activeSurfaceId === null
              : current.surfaces.some((surface) => surface.id === current.activeSurfaceId))
          ) {
            return current;
          }
          const surfaces = [...kept, ...added];
          const activeStillExists = surfaces.some(
            (surface) => surface.id === current.activeSurfaceId,
          );
          const closedActive = current.surfaces.find(
            (surface) => surface.id === current.activeSurfaceId,
          );
          const openerTabId =
            closedActive?.kind === "preview" && closedActive.resourceId
              ? openerTabIds?.get(closedActive.resourceId)
              : undefined;
          const fallbackBrowser =
            surfaces.find(
              (surface) => surface.kind === "preview" && surface.resourceId === openerTabId,
            ) ?? surfaces.find((surface) => surface.kind === "preview");
          // A closed session tab was the last surface: hide the panel rather than leave it on
          // the empty picker, as a user close would. A dropped `browser:new` placeholder does not count.
          const closedLastSessionTab =
            surfaces.length === 0 &&
            current.surfaces.some((surface) => surface.kind === "preview" && surface.resourceId);
          if (current.layout) {
            const focusedPane = current.focusedPaneId
              ? findLayoutPane(current.layout, current.focusedPaneId)
              : null;
            const focusedIsLauncher =
              focusedPane?.kind === "launcher" && focusedPane.surfaceIds.length === 0;
            const focusFallback =
              !focusedIsLauncher && !activeStillExists
                ? (fallbackBrowser?.id ?? surfaces[0]?.id ?? null)
                : undefined;
            return normalizeRightPanelLayoutState(
              {
                ...current,
                isOpen: closedLastSessionTab ? false : current.isOpen,
                surfaces,
                ...(focusFallback !== undefined ? { activeSurfaceId: focusFallback } : {}),
              },
              {
                focusSurfaceId: focusFallback,
                preserveFocusedLauncher: focusedIsLauncher,
              },
            );
          }
          return {
            ...current,
            isOpen: closedLastSessionTab ? false : current.isOpen,
            surfaces,
            activeSurfaceId: activeStillExists
              ? current.activeSurfaceId
              : (fallbackBrowser?.id ?? surfaces[0]?.id ?? null),
          };
        });
        if (next.byThreadKey !== state.byThreadKey) set(next);
      },
      reconcileFileSurfaces: (ref, workspaceAvailable) => {
        if (workspaceAvailable) return;
        const state = get();
        const next = automaticUpdate(state, scopedThreadKey(ref), (current) => {
          const surfaces = current.surfaces.filter(
            (surface) =>
              surface.kind !== "files" &&
              (surface.kind !== "file" || surface.attachment !== undefined),
          );
          if (surfaces.length === current.surfaces.length) return current;
          if (current.layout) {
            return normalizeRightPanelLayoutState(
              {
                ...current,
                isOpen: surfaces.length > 0 ? current.isOpen : false,
                surfaces,
              },
              { preserveFocusedLauncher: true },
            );
          }
          const activeStillExists = surfaces.some(
            (surface) => surface.id === current.activeSurfaceId,
          );
          return {
            ...current,
            isOpen: surfaces.length > 0 ? current.isOpen : false,
            surfaces,
            activeSurfaceId: activeStillExists
              ? current.activeSurfaceId
              : (surfaces.at(-1)?.id ?? null),
          };
        });
        if (next.byThreadKey !== state.byThreadKey) set(next);
      },
      reconcileTerminalSurfaces: (ref, serverIds, snapshotId) => {
        const state = get();
        const threadKey = scopedThreadKey(ref);
        const current = state.byThreadKey[threadKey] ?? EMPTY_THREAD_STATE;
        const previous = state.terminalObservationsByThreadKey[threadKey];
        const listed = new Set(serverIds);
        let next = current;
        // A different manager can start empty before old sessions reattach.
        for (const terminalId of previous?.snapshotId === snapshotId ? previous.ids : []) {
          if (listed.has(terminalId)) continue;
          for (const surface of next.surfaces) {
            if (surface.kind === "terminal" && surface.terminalIds.includes(terminalId)) {
              next = withoutTerminal(next, surface.id, terminalId);
            }
          }
        }
        const observedIds = next.surfaces
          .flatMap((surface) => (surface.kind === "terminal" ? surface.terminalIds : []))
          .filter((terminalId) => listed.has(terminalId))
          .toSorted();
        const observationUnchanged =
          observedIds.length === 0
            ? previous === undefined
            : previous?.snapshotId === snapshotId &&
              previous.ids.length === observedIds.length &&
              previous.ids.every((terminalId, index) => terminalId === observedIds[index]);
        if (next === current && observationUnchanged) return;
        const { [threadKey]: _previous, ...otherObservations } =
          state.terminalObservationsByThreadKey;
        set({
          ...(next === current ? {} : automaticUpdate(state, threadKey, () => next)),
          terminalObservationsByThreadKey:
            observedIds.length === 0
              ? otherObservations
              : { ...otherObservations, [threadKey]: { ids: observedIds, snapshotId } },
        });
      },
      show: (ref) =>
        set((state) =>
          userAction(state, scopedThreadKey(ref), (current) =>
            current.isOpen ? current : { ...current, isOpen: true },
          ),
        ),
      close: (ref) =>
        set((state) =>
          userAction(state, scopedThreadKey(ref), (current) =>
            current.isOpen ? { ...current, isOpen: false } : current,
          ),
        ),
      setMaximized: (ref, maximized) =>
        set((state) =>
          automaticUpdate(state, scopedThreadKey(ref), (current) => {
            if ((current.maximized ?? false) === maximized) return current;
            const { maximized: _maximized, ...rest } = current;
            return maximized ? { ...rest, maximized: true } : rest;
          }),
        ),
      toggleVisibility: (ref, inPopout) =>
        set((state) =>
          userAction(state, scopedThreadKey(ref), (current) => {
            // With only hidden tabs, explicitly opening the panel shows the launcher.
            if (
              inPopout &&
              current.activeSurfaceId !== null &&
              current.surfaces.every(isConversationSurface)
            ) {
              const { maximized: _maximized, ...rest } = current;
              return { ...rest, isOpen: true, activeSurfaceId: null };
            }
            return { ...current, isOpen: !current.isOpen };
          }),
        ),
      setThreadPanelOpen: (ref, presentation, open) =>
        set((state) => ({
          threadPanelVisibilityByThreadKey: updateThreadPanelVisibilityMap(
            state.threadPanelVisibilityByThreadKey,
            scopedThreadKey(ref),
            (visibility) => {
              const key = presentation === "inline" ? "inlineOpen" : "popoverOpen";
              return visibility[key] === open ? visibility : { ...visibility, [key]: open };
            },
          ),
        })),
      toggleThreadPanel: (ref, presentation) =>
        set((state) => ({
          threadPanelVisibilityByThreadKey: updateThreadPanelVisibilityMap(
            state.threadPanelVisibilityByThreadKey,
            scopedThreadKey(ref),
            (visibility) =>
              presentation === "inline"
                ? { ...visibility, inlineOpen: !visibility.inlineOpen }
                : { ...visibility, popoverOpen: !visibility.popoverOpen },
          ),
        })),
      removeThread: (ref) => {
        const threadKey = scopedThreadKey(ref);
        rightPanelStorage.forget(threadKey);
        set((state) => {
          if (
            !(threadKey in state.byThreadKey) &&
            !(threadKey in state.threadPanelVisibilityByThreadKey) &&
            !(threadKey in state.userActionRevisionByThreadKey) &&
            !(threadKey in state.closeRevisionByThreadKey) &&
            !(threadKey in state.terminalObservationsByThreadKey)
          ) {
            return state;
          }
          const { [threadKey]: _removed, ...byThreadKey } = state.byThreadKey;
          const { [threadKey]: _visibility, ...threadPanelVisibilityByThreadKey } =
            state.threadPanelVisibilityByThreadKey;
          const { [threadKey]: _revision, ...userActionRevisionByThreadKey } =
            state.userActionRevisionByThreadKey;
          const { [threadKey]: _closeRevision, ...closeRevisionByThreadKey } =
            state.closeRevisionByThreadKey;
          const { [threadKey]: _observation, ...terminalObservationsByThreadKey } =
            state.terminalObservationsByThreadKey;
          return {
            byThreadKey,
            threadPanelVisibilityByThreadKey,
            userActionRevisionByThreadKey,
            closeRevisionByThreadKey,
            terminalObservationsByThreadKey,
          };
        });
      },
    }),
    {
      name: RIGHT_PANEL_STORAGE_KEY,
      version: RIGHT_PANEL_STORAGE_VERSION,
      storage: rightPanelStorage,
      partialize: (state) => ({
        byThreadKey: Object.fromEntries(
          Object.entries(state.byThreadKey).flatMap(([threadKey, threadState]) =>
            isPullRequestsPanelKey(threadKey)
              ? []
              : [
                  [
                    threadKey,
                    { ...threadState, surfaces: threadState.surfaces.map(withoutReveal) },
                  ],
                ],
          ),
        ),
        threadPanelVisibilityByThreadKey: Object.fromEntries(
          Object.entries(state.threadPanelVisibilityByThreadKey).flatMap(
            ([threadKey, visibility]) =>
              visibility.inlineOpen ? [] : [[threadKey, { inlineOpen: false, popoverOpen: false }]],
          ),
        ),
        terminalObservationsByThreadKey: Object.fromEntries(
          Object.entries(state.terminalObservationsByThreadKey).filter(
            ([, observation]) => typeof observation.snapshotId === "string",
          ),
        ),
      }),
      migrate: migratePersistedRightPanelState,
      merge: (persistedState, currentState) => {
        const sanitized = migratePersistedRightPanelState(persistedState);
        return {
          ...currentState,
          ...sanitized,
          terminalObservationsByThreadKey:
            sanitized.terminalObservationsByThreadKey ??
            currentState.terminalObservationsByThreadKey,
        };
      },
      onRehydrateStorage: () => (state) => {
        for (const thread of Object.values(state?.byThreadKey ?? {})) {
          for (const surface of thread.surfaces) {
            if (surface.kind === "file") {
              lastFileRevealRequestId = Math.max(lastFileRevealRequestId, surface.revealRequestId);
            }
          }
        }
      },
    },
  ),
);

useRightPanelStore.subscribe((next, previous) => {
  if (next.closeRevisionByThreadKey === previous.closeRevisionByThreadKey) return;
  for (const [threadKey, revision] of Object.entries(next.closeRevisionByThreadKey)) {
    if (revision === previous.closeRevisionByThreadKey[threadKey]) continue;
    const threadRef = parseScopedThreadKey(threadKey);
    if (!threadRef) continue;
    const before = previous.byThreadKey[threadKey] ?? EMPTY_THREAD_STATE;
    const after = next.byThreadKey[threadKey] ?? EMPTY_THREAD_STATE;
    const removed = before.surfaces.filter(
      (surface) => !after.surfaces.some((entry) => entry.id === surface.id),
    );
    const closedInOrder = [
      ...removed.filter((surface) => surface.id !== before.activeSurfaceId),
      ...removed.filter((surface) => surface.id === before.activeSurfaceId),
    ];
    for (const surface of closedInOrder.map(withoutReveal)) {
      if (
        surface.kind === "terminal" ||
        (surface.kind === "preview" && surface.resourceId !== null)
      )
        continue;
      useClosedViewStore.getState().remember({ kind: "panel-tab", threadRef, surface });
    }
  }
});

// Navigates once the open is stored, so the page it leads to reads the new panel.
useRightPanelStore.subscribe(() => {
  const show = openedPanelPage;
  openedPanelPage = undefined;
  show?.();
});

function isConversationSurface(surface: RightPanelSurface) {
  return surface.kind === "thread" || surface.kind === "linked-thread";
}

/**
 * A panel as a thread pop-out shows it: without the tabs that hold another conversation. A
 * pop-out has one conversation, and the stored tabs wait for the thread to return.
 */
export function withoutConversationSurfaces(state: ThreadRightPanelState): ThreadRightPanelState {
  const surfaces = state.surfaces.filter((surface) => !isConversationSurface(surface));
  if (surfaces.length === state.surfaces.length) return state;
  if (state.layout) {
    const normalized = normalizeRightPanelLayoutState(
      { ...state, surfaces },
      { preserveFocusedLauncher: true },
    );
    return normalized.surfaces.length === 0 && !normalized.layout ? EMPTY_THREAD_STATE : normalized;
  }
  if (
    state.activeSurfaceId === null ||
    surfaces.some((surface) => surface.id === state.activeSurfaceId)
  ) {
    return { ...state, surfaces };
  }
  const fallback = surfaces[0];
  return fallback ? { ...state, surfaces, activeSurfaceId: fallback.id } : EMPTY_THREAD_STATE;
}

export function selectThreadRightPanelState(
  byThreadKey: Record<string, ThreadRightPanelState>,
  ref: ScopedThreadRef | null | undefined,
): ThreadRightPanelState {
  if (!ref) return EMPTY_THREAD_STATE;
  return byThreadKey[scopedThreadKey(ref)] ?? EMPTY_THREAD_STATE;
}

export function isRightPanelOpen(ref: ScopedThreadRef | null): boolean {
  return selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, ref).isOpen;
}

function selectThreadPanelVisibility(
  byThreadKey: Record<string, ThreadPanelVisibility>,
  ref: ScopedThreadRef | null | undefined,
): ThreadPanelVisibility {
  if (!ref) return DEFAULT_THREAD_PANEL_VISIBILITY;
  return byThreadKey[scopedThreadKey(ref)] ?? DEFAULT_THREAD_PANEL_VISIBILITY;
}

export function selectThreadPanelOpen(
  byThreadKey: Record<string, ThreadPanelVisibility>,
  ref: ScopedThreadRef | null | undefined,
  presentation: ThreadPanelPresentation,
): boolean {
  const visibility = selectThreadPanelVisibility(byThreadKey, ref);
  return presentation === "inline" ? visibility.inlineOpen : visibility.popoverOpen;
}

export function selectActiveRightPanel(
  byThreadKey: Record<string, ThreadRightPanelState>,
  ref: ScopedThreadRef | null | undefined,
): RightPanelKind | null {
  const state = selectThreadRightPanelState(byThreadKey, ref);
  if (!state.isOpen) return null;
  return state.surfaces.find((surface) => surface.id === state.activeSurfaceId)?.kind ?? null;
}

export function selectActiveRightPanelSurface(
  byThreadKey: Record<string, ThreadRightPanelState>,
  ref: ScopedThreadRef | null | undefined,
): RightPanelSurface | null {
  const state = selectThreadRightPanelState(byThreadKey, ref);
  if (!state.isOpen) return null;
  return selectSelectedRightPanelSurface(byThreadKey, ref);
}

export function selectSelectedRightPanelSurface(
  byThreadKey: Record<string, ThreadRightPanelState>,
  ref: ScopedThreadRef | null | undefined,
): RightPanelSurface | null {
  const state = selectThreadRightPanelState(byThreadKey, ref);
  return state.surfaces.find((surface) => surface.id === state.activeSurfaceId) ?? null;
}

export function selectVisibleRightPanelSurfaces(
  byThreadKey: Record<string, ThreadRightPanelState>,
  ref: ScopedThreadRef | null | undefined,
): RightPanelSurface[] {
  const state = selectThreadRightPanelState(byThreadKey, ref);
  const visibleIds = new Set(visibleSurfaceIdsOfLayout(state));
  if (visibleIds.size === 0) return [];
  return state.surfaces.filter((surface) => visibleIds.has(surface.id));
}

export function selectRightPanelFocusedPaneId(
  byThreadKey: Record<string, ThreadRightPanelState>,
  ref: ScopedThreadRef | null | undefined,
): string {
  const state = selectThreadRightPanelState(byThreadKey, ref);
  return resolveRightPanelLayout(state).focusedPaneId;
}

export function selectPaneSurfaceIds(
  state: ThreadRightPanelState,
  paneId: string,
): readonly string[] {
  const { root } = resolveRightPanelLayout(state);
  return findLayoutPane(root, paneId)?.surfaceIds ?? [];
}

export function hasMultipleRightPanelPanes(state: ThreadRightPanelState): boolean {
  return state.layout !== undefined && listLayoutPanes(state.layout).length > 1;
}
