import { useAtomValue } from "@effect/atom-react";
import { mSource, msg, T, useGT, useMessages } from "gt-react";
import { contextMenuSourceOf } from "../contextMenuSource";
import {
  preloadPullRequestDetailPanel,
  preloadRightPanelSurface,
  preloadThreadPullRequestsPanel,
} from "./chat/rightPanelSurfacePreload";
import type { MessageResolver } from "../i18n/messages";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  threadRuntimeIsActive,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import * as Atom from "effect/reactivity/Atom";
import { useProjects, useServerConfigs } from "~/state/entities";
import { environmentThreadShells } from "~/state/threads";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ContextMenuItem } from "@t3tools/contracts/ipc";
import type { IssueTrackerKind } from "@t3tools/contracts/issue";
import type { ResolvedKeybindingsConfig } from "@t3tools/contracts/keybindings";
import type { PreviewSessionSnapshot } from "@t3tools/contracts/preview";
import type { PullRequestState } from "@t3tools/contracts/pullRequest";
import { getTerminalLabel } from "@t3tools/shared/terminalLabelsCopy";
import { formatSubagentDisplayTitle } from "@t3tools/client-runtime/state/subagent-display";
import {
  closestCenter,
  DndContext,
  DragOverlay,
  type DragEndEvent,
  type DragMoveEvent,
  type DragStartEvent,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import { horizontalListSortingStrategy, SortableContext, useSortable } from "@dnd-kit/sortable";
import {
  Bot,
  CircleDotIcon,
  Columns2,
  Smartphone,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  FileDiff,
  Files,
  Globe2,
  MessagesSquare,
  Plus,
  Rows2,
  TerminalSquare,
  Volume2Icon,
  VolumeOffIcon,
  WorkflowIcon,
  X,
} from "lucide-react";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactElement,
  type ReactNode,
  type Ref,
  type RefObject,
  useEffect,
  useEffectEvent,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

import { isElectron } from "~/env";
import { acquireBrowserPointerShield } from "~/browser/browserSurfaceStore";
import type { DesktopPreviewOverlay } from "~/previewStateStore";
import { linkedThreadTitle } from "~/linkedThreadSurface";
import {
  DEFAULT_RIGHT_PANEL_PANE_ID,
  findPaneContainingSurface,
  resolveRightPanelLayout,
  RIGHT_PANEL_MIN_PANE_PX,
  type RightPanelLayoutNode,
  type RightPanelPaneNode,
  type RightPanelSplitEdge,
} from "~/rightPanelSplitLayout";
import { isPreviewFileSurface, type RightPanelSurface } from "~/rightPanelStore";
import { cn } from "~/lib/utils";
import { issueStatePresentation } from "~/components/issue/issuePresentation";
import { issueEnvironment } from "~/state/issues";
import {
  resolveShortcutCommand,
  shortcutLabelForCommand,
  type ShortcutMatchContext,
} from "~/keybindings";
import { readLocalApi } from "~/localApi";
import { useStableCallback } from "~/hooks/useStableCallback";
import { Button } from "~/components/ui/button";
import { AndroidIcon, AppleIcon } from "~/components/Icons";
import { Kbd } from "~/components/ui/kbd";
import {
  Menu,
  MenuItem,
  MenuPopup,
  MenuShortcut,
  MenuSub,
  MenuSubPopup,
  MenuSubTrigger,
  MenuTrigger,
} from "~/components/ui/menu";
import { useBrowserDefaults } from "~/browser/browserDefaults";
import { ScrollArea } from "~/components/ui/scroll-area";
import { PanelTabCloseButton } from "~/components/ui/panel-tab-close-button";
import { faviconUrlForOrigin } from "@t3tools/shared/favicon";
import { useTheme } from "~/hooks/useTheme";
import { useDeviceState } from "~/state/device";
import type { PreviewPanelInlineSize } from "~/hooks/usePreviewPanelInlineSize";
import {
  pullRequestEnvironment,
  pullRequestObservationReference,
  useHasSavedPullRequestSummary,
  useSharedPullRequestSummary,
} from "~/state/pullRequests";
import { useEnvironmentQuery } from "~/state/query";
import { COLLAPSED_SIDEBAR_TITLEBAR_INSET_CLASS } from "~/workspaceTitlebar";

import { PreviewPanelShell, type PreviewPanelMode } from "./preview/PreviewPanelShell";
import { FaviconImage } from "./preview/PreviewFaviconIcon";
import { previewBridge } from "./preview/previewBridge";
import { dispatchPreviewAction } from "./preview/previewActionBus";
import { preventThumbButtonFocus, takeThumbButtonNavigation } from "./preview/thumbButtons";
import { PierreEntryIcon } from "./chat/PierreEntryIcon";
import { resolvePullRequestState } from "./pullRequest/pullRequestPresentation";
import { resolvePullRequestReferenceHost } from "./pullRequest/pullRequestDetail.logic";
import { PullRequestGlyph } from "~/components/pullRequest/pullRequestIcons";
import { observeResize } from "~/lib/observeResize";
import { isElementOfAnyWindow, useOwnerWindow } from "~/lib/ownerWindow";
import { surfaceShortcutKey } from "~/lib/surfaceShortcutKey";
import { textDirection } from "~/textDirection";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { RightPanelSplitView, type RightPanelPanePlacement } from "./RightPanelSplitView";
import { TabPointerSensor, type TabPointerSensorOptions } from "./rightPanelTabSensor";

export interface RightPanelTabsHandle {
  closeSelectedTabs: () => boolean;
  getFocusedPaneId: () => string;
}

export interface RightPanelPaneRenderContext {
  readonly paneId: string;
  readonly surface: RightPanelSurface | null;
  readonly surfaces: readonly RightPanelSurface[];
  readonly activeSurfaceId: string | null;
  readonly isFocusedPane: boolean;
}

export interface RightPanelTabsProps {
  ref?: Ref<RightPanelTabsHandle>;
  mode: PreviewPanelMode;
  maximized?: boolean;
  open?: boolean;
  restoreFocusOnUnmount?: (origin: HTMLElement | null) => HTMLElement | null;
  keybindings: ResolvedKeybindingsConfig;
  getShortcutContext: () => ShortcutMatchContext;
  widthStorageKey?: string;
  defaultWidth?: number;
  inlineSize?: PreviewPanelInlineSize;
  layoutControls?: ReactNode;
  selectionScope?: string | null;
  surfaces: readonly RightPanelSurface[];
  layout?: RightPanelLayoutNode | undefined;
  focusedPaneId?: string | undefined;
  environmentId: EnvironmentId | null;
  activeSurfaceId: string | null;
  pendingSurfaceIds: ReadonlySet<string>;
  previewSessions: Readonly<Record<string, PreviewSessionSnapshot>>;
  desktopByTabId: Readonly<Record<string, DesktopPreviewOverlay>>;
  /** Maps server-local session ids to desktop runtime ids; session ids cannot address desktop operations. */
  previewRuntimeTabId?: ((tabId: string) => string) | undefined;
  terminalLabelsById: ReadonlyMap<string, string>;
  onActivate: (surface: RightPanelSurface) => void;
  onFocusPane?: ((paneId: string) => void) | undefined;
  onSplitPane?: ((paneId: string, edge: RightPanelSplitEdge) => void) | undefined;
  onSplitSurface?: ((surface: RightPanelSurface, edge: RightPanelSplitEdge) => void) | undefined;
  onMoveSurfacesToPane?:
    | ((
        surfaceIds: readonly string[],
        targetPaneId: string,
        targetSurfaceId?: string,
        placement?: "before" | "after",
      ) => void)
    | undefined;
  onSplitSurfacesToEdge?:
    | ((surfaceIds: readonly string[], targetPaneId: string, edge: RightPanelSplitEdge) => void)
    | undefined;
  onResizeSplit?: ((splitId: string, sizes: readonly number[]) => void) | undefined;
  onClosePane?: ((paneId: string) => void) | undefined;
  onKeepFile?: (relativePath: string) => void;
  onRenameDevice?: (surfaceId: string, title: string) => void;
  onCloseSurface: (surface: RightPanelSurface) => void;
  onCloseSelectedSurfaces: (surfaces: readonly RightPanelSurface[]) => void;
  /** Moves a subagent, side chat or linked thread tab to the main screen. */
  onOpenInMainView?: (
    surface: Extract<RightPanelSurface, { kind: "thread" | "linked-thread" }>,
  ) => void;
  onCloseOtherSurfaces: (surface: RightPanelSurface) => void;
  onCloseSurfacesToRight: (surface: RightPanelSurface) => void;
  onCloseAllSurfaces: () => void;
  onMoveSurfaces?: (surfaceIds: readonly string[], targetId: string) => void;
  onCopyFilePath: (relativePath: string) => void;
  onDuplicateBrowser?: (surface: RightPanelSurface) => void;
  onAddBrowser: () => void;
  /** Keep separate from the DOM click handler so a MouseEvent cannot become a profile id. */
  onAddBrowserInProfile: (profileId: string) => void;
  onAddTerminal: () => void;
  onAddDiff: () => void;
  onAddFiles: () => void;
  onAddPullRequest: () => void;
  onAddPullRequests: () => void;
  onAddDevice: () => void;
  /** Absent where subagents are not offered (e.g. non-thread pages). */
  onAddSubagents?: (() => void) | undefined;
  /** Absent where side chats are not offered. */
  onAddSideChat?: (() => void) | undefined;
  browserAvailable: boolean;
  terminalAvailable: boolean;
  diffAvailable: boolean;
  filesAvailable: boolean;
  pullRequestAvailable: boolean;
  pullRequestsAvailable: boolean;
  deviceAvailable: boolean;
  subagentsAvailable?: boolean;
  subagentsStatus?: "approval" | "user_input" | "running" | null | undefined;
  sideChatAvailable?: boolean;
  /** Overrides the default reason while side chats are available but cannot start. */
  sideChatDisabledReason?: string | null;
  pullRequestStatusSeeds?: Readonly<Record<string, PullRequestTabStatusSeed>>;
  /** Per-pane content renderer when split panes are enabled. */
  renderSurfaceContent?: ((pane: RightPanelPaneRenderContext) => ReactNode) | undefined;
  children?: ReactNode;
}

export interface PullRequestTabStatus {
  projectId: string;
  repository: string;
  number: number;
  state: PullRequestState;
  isDraft: boolean;
}

export type PullRequestTabStatusSeed = Pick<PullRequestTabStatus, "state" | "isDraft">;

function shouldOpenDefaultBrowserProfileFromMenuClick(pointerType: string | undefined): boolean {
  return pointerType !== "touch";
}

const SURFACE_DISABLED_REASONS = {
  browser: msg("Browser previews are only available in the T3 Code desktop app."),
  terminal: msg("Terminal surfaces are only available from a project thread."),
  files: msg("Files are only available when a project is open."),
  diff: msg("Diff is only available for server threads in Git repositories."),
  pullRequest: msg("This thread's branch has no pull request yet."),
  pullRequests: msg("This thread has no linked items."),
  device: msg("Devices are only available from a thread."),
  subagents: msg("This thread has no subagents yet."),
  sideChat: msg("Side chats start after the first message."),
} as const;

// Closed keepMounted popups must stop blocking shortcuts once their exit transition ends.
const LAUNCHER_SHORTCUT_BLOCKING_LAYERS = [
  "dialog-popup",
  "media-dialog-popup",
  "alert-dialog-popup",
  "command-dialog-popup",
  "menu-popup",
  "select-popup",
  "popover-popup",
  "combobox-popup",
  "autocomplete-popup",
]
  .map((slot) => `[data-slot="${slot}"]:is([data-open],[data-ending-style])`)
  .concat('[data-context-menu="true"]')
  .join(",");

const SURFACE_UNAVAILABLE_HINTS = {
  browser: msg("Only available in the desktop app."),
  terminal: msg("Available when a project is open."),
  files: msg("Available when a project is open."),
  diff: msg("Available for Git repositories."),
  pullRequest: msg("No pull request on this branch yet."),
  pullRequests: msg("No linked items available."),
  device: msg("Available from a thread."),
  subagents: msg("No subagents in this thread yet."),
  sideChat: msg("Available after the first message."),
} as const;

type TabContextMenuAction =
  | "open-in-main-view"
  | "split-right"
  | "split-down"
  | "keep-open"
  | "rename"
  | "copy-path"
  | "duplicate"
  | "toggle-mute"
  | "close"
  | "close-selected"
  | "close-others"
  | "close-to-right"
  | "close-pane"
  | "close-all";

const TAB_SCROLL_EDGE_TOLERANCE = 1;
const TAB_POINTER_SENSOR_OPTIONS: TabPointerSensorOptions = {
  horizontalDistance: 8,
  verticalDistance: 24,
  touchDelayMs: 200,
  touchTolerancePx: 8,
};

type TabDropTarget =
  | { readonly kind: "edge"; readonly paneId: string; readonly edge: RightPanelSplitEdge }
  | { readonly kind: "center"; readonly paneId: string }
  | {
      readonly kind: "tab";
      readonly paneId: string;
      readonly surfaceId: string;
      readonly placement: "before" | "after";
    }
  | { readonly kind: "tabbar"; readonly paneId: string }
  | { readonly kind: "self"; readonly paneId: string }
  | { readonly kind: "invalid" };

interface ActiveTabDrag {
  readonly sourcePaneId: string;
  readonly surface: RightPanelSurface;
  readonly movingIds: readonly string[];
}

function resolveTabDropTarget(input: {
  readonly container: HTMLElement | null;
  readonly clientX: number;
  readonly clientY: number;
  readonly activeDrag: ActiveTabDrag;
  readonly panes: readonly RightPanelPaneNode[];
  readonly canSplit: boolean;
  readonly canMoveToPane: boolean;
}): TabDropTarget {
  const { container, clientX, clientY, activeDrag, panes, canSplit, canMoveToPane } = input;
  if (!container) return { kind: "invalid" };
  const movingSet = new Set(activeDrag.movingIds);
  const paneEls = Array.from(container.querySelectorAll<HTMLElement>("[data-right-panel-pane]"));

  for (const paneEl of paneEls) {
    const paneRect = paneEl.getBoundingClientRect();
    if (
      clientX < paneRect.left ||
      clientX > paneRect.right ||
      clientY < paneRect.top ||
      clientY > paneRect.bottom
    ) {
      continue;
    }
    const paneId = paneEl.dataset.rightPanelPane;
    if (!paneId) continue;

    const tabbarEl = paneEl.querySelector<HTMLElement>("[data-right-panel-tabbar]");
    if (tabbarEl) {
      const tabbarRect = tabbarEl.getBoundingClientRect();
      if (
        clientX >= tabbarRect.left &&
        clientX <= tabbarRect.right &&
        clientY >= tabbarRect.top &&
        clientY <= tabbarRect.bottom
      ) {
        const viewport = tabScrollViewport(
          paneEl.querySelector<HTMLDivElement>("[data-right-panel-tab-list]"),
        );
        const vpRect = viewport?.getBoundingClientRect() ?? tabbarRect;
        const visibleTabs: Array<{
          readonly id: string;
          readonly left: number;
          readonly right: number;
          readonly midpoint: number;
        }> = [];
        for (const tabEl of paneEl.querySelectorAll<HTMLElement>("[data-right-panel-tab-id]")) {
          const tabId = tabEl.dataset.rightPanelTabId;
          if (!tabId) continue;
          const rect = tabEl.getBoundingClientRect();
          const visibleLeft = Math.max(rect.left, vpRect.left);
          const visibleRight = Math.min(rect.right, vpRect.right);
          if (visibleRight <= visibleLeft) continue;
          visibleTabs.push({
            id: tabId,
            left: visibleLeft,
            right: visibleRight,
            midpoint: (rect.left + rect.right) / 2,
          });
        }

        // Direct hit on any visible tab (including the dragged tab itself -> no-op "self").
        for (const tab of visibleTabs) {
          if (clientX >= tab.left && clientX <= tab.right) {
            if (movingSet.has(tab.id)) {
              return { kind: "self", paneId };
            }
            return {
              kind: "tab",
              paneId,
              surfaceId: tab.id,
              placement: clientX < tab.midpoint ? "before" : "after",
            };
          }
        }

        // Pointer fell in a gap between/around visible tabs inside the strip.
        if (visibleTabs.length > 0) {
          const first = visibleTabs[0]!;
          if (clientX < first.left) {
            if (movingSet.has(first.id)) return { kind: "self", paneId };
            return { kind: "tab", paneId, surfaceId: first.id, placement: "before" };
          }
          for (let index = 0; index < visibleTabs.length - 1; index += 1) {
            const leftTab = visibleTabs[index]!;
            const rightTab = visibleTabs[index + 1]!;
            if (clientX > leftTab.right && clientX < rightTab.left) {
              if (movingSet.has(leftTab.id) || movingSet.has(rightTab.id)) {
                return { kind: "self", paneId };
              }
              return { kind: "tab", paneId, surfaceId: leftTab.id, placement: "after" };
            }
          }
          const last = visibleTabs.at(-1)!;
          if (paneId === activeDrag.sourcePaneId && movingSet.has(last.id)) {
            return { kind: "self", paneId };
          }
        }

        if (paneId !== activeDrag.sourcePaneId && !canMoveToPane) {
          return { kind: "invalid" };
        }
        return { kind: "tabbar", paneId };
      }
    }

    const contentEl = paneEl.querySelector<HTMLElement>("[data-right-panel-surface-content]");
    if (!contentEl) return { kind: "invalid" };
    const contentRect = contentEl.getBoundingClientRect();
    if (
      contentRect.width <= 0 ||
      contentRect.height <= 0 ||
      clientX < contentRect.left ||
      clientX > contentRect.right ||
      clientY < contentRect.top ||
      clientY > contentRect.bottom
    ) {
      return { kind: "invalid" };
    }

    const paneNode = panes.find((entry) => entry.id === paneId);
    const movingWholeTargetPane =
      paneNode !== undefined &&
      paneNode.surfaceIds.length > 0 &&
      paneNode.surfaceIds.every((id) => movingSet.has(id));

    const rx = (clientX - contentRect.left) / contentRect.width;
    const ry = (clientY - contentRect.top) / contentRect.height;
    const distances: Array<{ edge: RightPanelSplitEdge; value: number }> = [
      { edge: "left", value: rx },
      { edge: "right", value: 1 - rx },
      { edge: "top", value: ry },
      { edge: "bottom", value: 1 - ry },
    ];
    distances.sort((a, b) => a.value - b.value);
    const closest = distances[0]!;

    if (canSplit && !movingWholeTargetPane && closest.value < 0.25) {
      const horizontal = closest.edge === "left" || closest.edge === "right";
      const hasRoom = horizontal
        ? contentRect.width >= RIGHT_PANEL_MIN_PANE_PX * 2
        : contentRect.height >= RIGHT_PANEL_MIN_PANE_PX * 2;
      if (hasRoom) {
        return { kind: "edge", paneId, edge: closest.edge };
      }
    }

    if (canMoveToPane && paneId !== activeDrag.sourcePaneId) {
      return { kind: "center", paneId };
    }
    return { kind: "invalid" };
  }

  return { kind: "invalid" };
}

function tabScrollViewport(root: HTMLDivElement | null): HTMLDivElement | null {
  return root?.querySelector<HTMLDivElement>('[data-slot="scroll-area-viewport"]') ?? null;
}

function previewTabIdOf(
  surface: RightPanelSurface,
  sessions: Readonly<Record<string, PreviewSessionSnapshot>>,
): string | null {
  if (surface.kind !== "preview" || !surface.resourceId) return null;
  return sessions[surface.resourceId]?.tabId ?? null;
}

/**
 * Stays disabled until desktop overlay state arrives: a server session id can
 * resolve while the preview manager's createTab is still in flight, and muting
 * then fails with a PreviewTabNotFoundError nothing surfaces to the user.
 */
function tabMuteMenuItem(
  input: {
    overlay: DesktopPreviewOverlay | null;
    canResolveRuntimeTabId: boolean;
  },
  resolve: MessageResolver = mSource,
): { label: string; disabled: boolean } {
  const muted = input.overlay?.audioMuted ?? false;
  return {
    label: muted ? resolve(msg("Unmute tab")) : resolve(msg("Mute tab")),
    disabled: input.overlay === null || !input.canResolveRuntimeTabId,
  };
}

type TabAudioState = "none" | "audible" | "muted";

function tabAudioState(overlay: DesktopPreviewOverlay | null): TabAudioState {
  if (!overlay?.audible) return "none";
  return overlay.audioMuted ? "muted" : "audible";
}

type SurfaceShortcutEvent = Pick<
  KeyboardEvent,
  "altKey" | "ctrlKey" | "defaultPrevented" | "isComposing" | "key" | "metaKey"
> &
  Partial<Pick<KeyboardEvent, "code" | "getModifierState">>;

export function surfaceShortcutActionForKey<
  const Action extends { available: boolean; shortcut: string },
>(actions: readonly Action[], event: SurfaceShortcutEvent): Action | null {
  if (event.defaultPrevented || event.isComposing) return null;
  if (event.metaKey || event.ctrlKey || event.altKey) return null;
  const key = surfaceShortcutKey(event);
  return (
    actions.find((action) => action.available && action.shortcut.toLowerCase() === key) ?? null
  );
}

/** Skip contenteditable=false islands to find their editable host, matching the composer typing guard. */
function surfaceShortcutTargetsTypingContext(
  target: { closest(selectors: string): unknown } | null,
): boolean {
  return (
    target?.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"])') !=
    null
  );
}

function DisabledReasonTooltip(props: { reason: string; trigger: ReactElement }) {
  return <SharedTooltipTrigger render={props.trigger} label={props.reason} disabled={false} />;
}

function SurfaceMenuItem(props: {
  available: boolean;
  disabledReason?: string;
  shortcut: string;
  onPreload?: () => void;
  onClick: () => void;
  children: ReactNode;
}) {
  const item = (
    <MenuItem
      className={!props.available ? "data-disabled:pointer-events-auto" : undefined}
      onPointerEnter={props.available ? props.onPreload : undefined}
      onFocus={props.available ? props.onPreload : undefined}
      onClick={props.onClick}
      disabled={!props.available}
      aria-keyshortcuts={props.shortcut}
    >
      {props.children}
      <MenuShortcut>{props.shortcut}</MenuShortcut>
    </MenuItem>
  );
  if (props.available || !props.disabledReason) return item;
  return <DisabledReasonTooltip reason={props.disabledReason} trigger={item} />;
}

function RightPanelEmptyState(props: {
  open: boolean;
  onAddBrowser: () => void;
  onAddBrowserInProfile: (profileId: string) => void;
  browserProfiles: ReadonlyArray<{ readonly id: string; readonly name: string }>;
  onAddTerminal: () => void;
  onAddDiff: () => void;
  onAddFiles: () => void;
  onAddPullRequest: () => void;
  onAddPullRequests: () => void;
  onAddDevice: () => void;
  /** Absent where subagents are not offered. */
  onAddSubagents?: (() => void) | undefined;
  /** Absent where side chats are not offered. */
  onAddSideChat?: (() => void) | undefined;
  browserAvailable: boolean;
  terminalAvailable: boolean;
  diffAvailable: boolean;
  filesAvailable: boolean;
  pullRequestAvailable: boolean;
  pullRequestsAvailable: boolean;
  deviceAvailable: boolean;
  subagentsAvailable: boolean;
  sideChatAvailable: boolean;
  sideChatDisabledReason: string | null;
}) {
  const gt = useGT();
  const messages = useMessages();
  const [highlight, setHighlight] = useState(-1);

  const actions = [
    {
      label: msg("Browser"),
      icon: Globe2,
      shortcut: "B",
      available: props.browserAvailable,
      disabledReason: messages(SURFACE_UNAVAILABLE_HINTS.browser),
      onClick: props.onAddBrowser,
    },
    {
      label: msg("Terminal"),
      icon: TerminalSquare,
      shortcut: "T",
      available: props.terminalAvailable,
      disabledReason: messages(SURFACE_UNAVAILABLE_HINTS.terminal),
      onClick: props.onAddTerminal,
    },
    {
      label: msg("Files"),
      icon: Files,
      shortcut: "F",
      available: props.filesAvailable,
      disabledReason: messages(SURFACE_UNAVAILABLE_HINTS.files),
      onClick: props.onAddFiles,
    },
    {
      label: msg("Diff"),
      icon: FileDiff,
      shortcut: "D",
      available: props.diffAvailable,
      disabledReason: messages(SURFACE_UNAVAILABLE_HINTS.diff),
      onClick: props.onAddDiff,
    },
    {
      label: msg("Pull request"),
      icon: PullRequestGlyph.pullRequest,
      shortcut: "P",
      available: props.pullRequestAvailable,
      disabledReason: messages(SURFACE_UNAVAILABLE_HINTS.pullRequest),
      onPreload: preloadPullRequestDetailPanel,
      onClick: props.onAddPullRequest,
    },
    {
      label: msg("Linked items"),
      icon: PullRequestGlyph.link,
      shortcut: "L",
      available: props.pullRequestsAvailable,
      disabledReason: messages(SURFACE_UNAVAILABLE_HINTS.pullRequests),
      onPreload: preloadThreadPullRequestsPanel,
      onClick: props.onAddPullRequests,
    },
    {
      label: msg("Device"),
      description: msg("Watch an iOS Simulator or Android Emulator."),
      icon: Smartphone,
      shortcut: "M",
      available: props.deviceAvailable,
      disabledReason: messages(SURFACE_UNAVAILABLE_HINTS.device),
      onClick: props.onAddDevice,
    },
    ...(props.onAddSubagents
      ? [
          {
            label: msg("Subagents"),
            description: msg("Watch and open subagents running for this thread."),
            icon: Bot,
            shortcut: "A",
            available: props.subagentsAvailable,
            disabledReason: messages(SURFACE_UNAVAILABLE_HINTS.subagents),
            onClick: props.onAddSubagents,
          },
        ]
      : []),
    ...(props.onAddSideChat
      ? [
          {
            label: msg("Side chat"),
            description: msg("Ask a side question while this thread keeps working."),
            icon: MessagesSquare,
            shortcut: "S",
            available: props.sideChatAvailable && !props.sideChatDisabledReason,
            disabledReason:
              props.sideChatDisabledReason ?? messages(SURFACE_UNAVAILABLE_HINTS.sideChat),
            onClick: props.onAddSideChat,
          },
        ]
      : []),
  ] as const;

  type SurfaceAction = (typeof actions)[number];

  const availableActions = actions.filter((action) => action.available);
  const highlightIndex =
    availableActions.length === 0 ? -1 : Math.min(highlight, availableActions.length - 1);

  // The panel's own window: a thread pop-out's panel must not take the main window's keys.
  const view = useOwnerWindow();
  const handleShortcut = useEffectEvent((event: KeyboardEvent) => {
    if (!props.open) return;
    const action = surfaceShortcutActionForKey(availableActions, event);
    if (!action) return;
    if (view.document.querySelector(LAUNCHER_SHORTCUT_BLOCKING_LAYERS)) return;
    const target = event.composedPath()[0] ?? event.target;
    if (isElementOfAnyWindow(target) && surfaceShortcutTargetsTypingContext(target)) return;
    event.preventDefault();
    event.stopPropagation();
    action.onClick();
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes a capture-phase window keydown listener for surface shortcuts while the menu is mounted
  useEffect(() => {
    const handler = (event: KeyboardEvent) => handleShortcut(event);
    view.addEventListener("keydown", handler, true);
    return () => view.removeEventListener("keydown", handler, true);
  }, [view]);

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
    if (availableActions.length === 0) return;
    if (event.key === "ArrowDown" || event.key === "ArrowRight") {
      event.preventDefault();
      setHighlight((highlightIndex + 1) % availableActions.length);
      return;
    }
    if (event.key === "ArrowUp" || event.key === "ArrowLeft") {
      event.preventDefault();
      setHighlight(
        highlightIndex === -1
          ? availableActions.length - 1
          : (highlightIndex - 1 + availableActions.length) % availableActions.length,
      );
      return;
    }
    if (event.key === "Enter") {
      if (event.target !== event.currentTarget) return;
      const action = availableActions[highlightIndex];
      if (!action) return;
      event.preventDefault();
      action.onClick();
    }
  };

  const isHighlighted = (action: SurfaceAction) =>
    highlightIndex !== -1 && availableActions[highlightIndex] === action;

  const actionIcon = (action: SurfaceAction, iconClassName = "size-4") => {
    const Icon = action.icon;
    return (
      <span className="relative inline-flex shrink-0">
        <Icon className={iconClassName} />
      </span>
    );
  };

  return (
    <div
      data-workspace-focus-default
      tabIndex={0}
      onKeyDown={handleKeyDown}
      role="group"
      aria-label={gt`Open a surface`}
      data-surface-launcher-keys={
        props.open ? availableActions.map((action) => action.shortcut).join("") : undefined
      }
      className={cn(
        "scrollbar-gutter-both flex min-h-0 flex-1 items-center justify-center overflow-y-auto px-6 outline-none",
        "pb-(--workspace-topbar-height)",
      )}
    >
      <div className="w-full max-w-xs py-6">
        <h3 className="mb-3 text-center font-medium text-foreground text-sm">
          <T>Open a surface</T>
        </h3>
        <div className="flex flex-col gap-0.5">
          {actions.map((action) =>
            action.available ? (
              <div
                key={action.label}
                className="group relative"
                onMouseEnter={() => setHighlight(availableActions.indexOf(action))}
                onMouseLeave={() =>
                  setHighlight((current) =>
                    current === availableActions.indexOf(action) ? -1 : current,
                  )
                }
              >
                <button
                  type="button"
                  onPointerEnter={"onPreload" in action ? action.onPreload : undefined}
                  onFocus={"onPreload" in action ? action.onPreload : undefined}
                  onClick={action.onClick}
                  className={cn(
                    "flex h-8 w-full cursor-pointer items-center gap-2.5 rounded-(--control-radius) px-2.5 text-left text-sm transition-colors group-hover:bg-accent/60",
                    isHighlighted(action) &&
                      "bg-accent/60 forced-colors:outline-2 forced-colors:outline-solid forced-colors:-outline-offset-2",
                  )}
                >
                  {actionIcon(action, "size-4")}
                  <span
                    className={cn(
                      "min-w-0 flex-1 truncate",
                      action.label === "Browser" && props.browserProfiles.length > 1 && "pr-7",
                    )}
                  >
                    {messages(action.label)}
                  </span>
                  <Kbd>{action.shortcut}</Kbd>
                </button>
                {action.label === "Browser" && props.browserProfiles.length > 1 ? (
                  <Menu>
                    <MenuTrigger
                      render={
                        <Button
                          aria-label={gt`Open browser in a profile`}
                          className="absolute top-1/2 right-8 -translate-y-1/2"
                          size="icon-xs"
                          variant="ghost-muted"
                        />
                      }
                    >
                      <ChevronDown className="size-3.5" />
                    </MenuTrigger>
                    <MenuPopup align="end" side="bottom" sideOffset={6} className="max-w-56">
                      {props.browserProfiles.map((profile) => (
                        <MenuItem
                          key={profile.id}
                          onClick={() => props.onAddBrowserInProfile(profile.id)}
                        >
                          <span className="min-w-0 truncate" dir={textDirection(profile.name)}>
                            {profile.name}
                          </span>
                        </MenuItem>
                      ))}
                    </MenuPopup>
                  </Menu>
                ) : null}
              </div>
            ) : (
              <DisabledReasonTooltip
                key={action.label}
                reason={action.disabledReason}
                trigger={
                  <div
                    role="button"
                    tabIndex={0}
                    aria-disabled="true"
                    className="flex h-8 w-full cursor-default items-center gap-2.5 rounded-(--control-radius) px-2.5 text-left text-sm opacity-50"
                  >
                    {actionIcon(action, "size-4")}
                    <span className="min-w-0 flex-1 truncate">{messages(action.label)}</span>
                    <Kbd>{action.shortcut}</Kbd>
                  </div>
                }
              />
            ),
          )}
        </div>
      </div>
    </div>
  );
}

function surfaceTitle(
  surface: RightPanelSurface,
  sessions: Readonly<Record<string, PreviewSessionSnapshot>>,
  terminalLabelsById: ReadonlyMap<string, string>,
  resolve: MessageResolver = mSource,
): string {
  switch (surface.kind) {
    case "diff":
      return resolve(msg("Diff"));
    case "files":
      return resolve(msg("Files"));
    case "file":
      return surface.relativePath.slice(
        Math.max(surface.relativePath.lastIndexOf("/"), surface.relativePath.lastIndexOf("\\")) + 1,
      );
    case "terminal":
      return (
        terminalLabelsById.get(surface.activeTerminalId) ??
        getTerminalLabel(surface.activeTerminalId, resolve)
      );
    case "pull-request":
      return `#${surface.number}`;
    case "pull-requests":
      return resolve(msg("Linked items"));
    case "subagents":
      return resolve(msg("Subagents"));
    case "issue":
      // A git host numbers its issues; a tracker with keys of its own, such as Linear, names them.
      return /^\d+$/.test(surface.key) ? `#${surface.key}` : surface.key;
    case "device":
      return surface.title ?? surface.target?.name ?? resolve(msg("Device"));
    case "thread":
      // Until the thread's own title loads.
      return resolve(msg("Thread"));
    case "workflow-run":
      return surface.title;
    case "linked-thread":
      return linkedThreadTitle(surface, resolve(msg`Thread on ${{ label: surface.label }}`));
    case "preview": {
      const snapshot = surface.resourceId ? sessions[surface.resourceId] : null;
      if (!snapshot || snapshot.navStatus._tag === "Idle") return resolve(msg("Browser"));
      if (snapshot.navStatus.title.trim().length > 0) return snapshot.navStatus.title;
      try {
        return new URL(snapshot.navStatus.url).host || resolve(msg("Browser"));
      } catch {
        return resolve(msg("Browser"));
      }
    }
  }
}

function PreviewFavicon({ capturedUrl, url }: { capturedUrl: string | null; url: string | null }) {
  const publicProviderUrl = faviconUrlForOrigin(url, 32);
  return (
    <FaviconImage
      sources={[capturedUrl, publicProviderUrl]}
      fallback={<Globe2 className="size-3 shrink-0" />}
      className="size-3 shrink-0 rounded-sm object-contain"
    />
  );
}

function sameOrigin(left: string, right: string): boolean {
  try {
    return new URL(left).origin === new URL(right).origin;
  } catch {
    return false;
  }
}

function previewFaviconOf(
  surface: RightPanelSurface,
  sessions: Readonly<Record<string, PreviewSessionSnapshot>>,
  desktopByTabId: Readonly<Record<string, DesktopPreviewOverlay>>,
): { url: string | null; capturedUrl: string | null } {
  const snapshot =
    surface.kind === "preview" && surface.resourceId ? sessions[surface.resourceId] : null;
  const url = !snapshot || snapshot.navStatus._tag === "Idle" ? null : snapshot.navStatus.url;
  const favicon = snapshot ? (desktopByTabId[snapshot.tabId]?.favicon ?? null) : null;
  const capturedUrl = favicon && url && sameOrigin(favicon.pageUrl, url) ? favicon.dataUrl : null;
  return { url, capturedUrl };
}

function SurfaceIcon({
  surface,
  previewUrl,
  previewCapturedUrl,
  theme,
  environmentId,
  pullRequestStatusSeed,
  subagentsStatus,
}: {
  surface: RightPanelSurface;
  previewUrl: string | null;
  previewCapturedUrl: string | null;
  theme: "light" | "dark";
  environmentId: EnvironmentId | null;
  pullRequestStatusSeed: PullRequestTabStatusSeed | undefined;
  subagentsStatus?: "approval" | "user_input" | "running" | null | undefined;
}) {
  switch (surface.kind) {
    case "preview":
      return <PreviewFavicon capturedUrl={previewCapturedUrl} url={previewUrl} />;
    case "diff":
      return <FileDiff className="size-3 shrink-0" />;
    case "files":
      return <Files className="size-3 shrink-0" />;
    case "file":
      return (
        <PierreEntryIcon
          pathValue={surface.relativePath}
          kind="file"
          theme={theme}
          className="size-3"
        />
      );
    case "terminal":
      return <TerminalSquare className="size-3 shrink-0" />;
    case "pull-request":
      return (
        <PullRequestSurfaceIcon
          surface={surface}
          environmentId={environmentId}
          seed={pullRequestStatusSeed}
        />
      );
    case "pull-requests":
      return <PullRequestGlyph.link className="size-3 shrink-0" />;
    case "subagents":
      return (
        <>
          <Bot className="size-3 shrink-0" />
          {subagentsStatus ? (
            <span
              className={cn(
                "absolute -top-0.5 -right-0.5 size-1.5 rounded-full",
                subagentsStatus === "running" ? "bg-muted-foreground" : "bg-info",
              )}
              aria-hidden
            />
          ) : null}
        </>
      );
    case "issue":
      return <IssueSurfaceIcon surface={surface} environmentId={environmentId} />;
    case "thread":
      return <SideChatTabIcon environmentId={environmentId} threadId={surface.threadId} />;
    case "linked-thread":
      return <MessagesSquare className="size-3 shrink-0" />;
    case "workflow-run":
      return <WorkflowIcon className="size-3 shrink-0" />;
    case "device":
      return surface.target?.platform === "ios" ? (
        <AppleIcon className="size-3 shrink-0" />
      ) : surface.target?.platform === "android" ? (
        <AndroidIcon className="size-3 shrink-0" />
      ) : (
        <Smartphone className="size-3 shrink-0" />
      );
  }
}

const SIDE_CHAT_STATE_LABELS = {
  "needs approval": msg("needs approval"),
  "needs input": msg("needs input"),
  running: msg({ context: "side chat status" })`running`,
} as const;

/** What a side chat tab's dot shows and its title's accessible name says. */
function sideChatTabState(shell: EnvironmentThreadShell | null) {
  if (shell === null) return null;
  if (shell.hasPendingApprovals || shell.pendingSubagentRequest === "approval") {
    return "needs approval";
  }
  if (shell.hasPendingUserInput || shell.pendingSubagentRequest === "user_input") {
    return "needs input";
  }
  return threadRuntimeIsActive(shell.runtime) ? "running" : null;
}

const NO_THREAD_SHELL = Atom.make<EnvironmentThreadShell | null>(null);
const selectIsSubagentTab = (shell: EnvironmentThreadShell | null) =>
  shell !== null && shell.lineage.relationshipToParent === "subagent";
const selectSideChatTabTitle = (shell: EnvironmentThreadShell | null) =>
  shell === null
    ? null
    : shell.lineage.relationshipToParent === "subagent"
      ? formatSubagentDisplayTitle(shell.title)
      : shell.title;

// Static dots: a side chat or subagent tab can stay open for a whole run.
function SideChatTabIcon(props: { environmentId: EnvironmentId | null; threadId: ThreadId }) {
  const shellAtom =
    props.environmentId === null
      ? NO_THREAD_SHELL
      : environmentThreadShells.quietThreadShellAtom(
          scopeThreadRef(props.environmentId, props.threadId),
        );
  const state = useAtomValue(shellAtom, sideChatTabState);
  const isSubagent = useAtomValue(shellAtom, selectIsSubagentTab);
  const Icon = isSubagent ? Bot : MessagesSquare;
  return (
    <>
      <Icon className="size-3 shrink-0" />
      {state === null ? null : (
        <span
          className={cn(
            "absolute -top-0.5 -right-0.5 size-1.5 rounded-full",
            state === "running" ? "bg-muted-foreground" : "bg-info",
          )}
          aria-hidden
        />
      )}
    </>
  );
}

/** The issue's own state mark, from the detail its panel already reads; a plain dot until then. */
function IssueSurfaceIcon({
  surface,
  environmentId,
}: {
  surface: Extract<RightPanelSurface, { kind: "issue" }>;
  environmentId: EnvironmentId | null;
}) {
  const resolvedEnvironmentId =
    (surface.environmentId as EnvironmentId | undefined) ?? environmentId;
  const detail = useEnvironmentQuery(
    resolvedEnvironmentId === null
      ? null
      : issueEnvironment.detail({
          environmentId: resolvedEnvironmentId,
          input: {
            projectId: surface.projectId as ProjectId,
            tracker: surface.tracker as IssueTrackerKind,
            ...(surface.host ? { host: surface.host } : {}),
            scope: surface.scope,
            key: surface.key,
          },
        }),
  ).data;
  if (detail === null) return <CircleDotIcon className="size-3 shrink-0" />;
  const presentation = issueStatePresentation(detail.state);
  return (
    <presentation.Icon
      role="img"
      aria-label={presentation.label}
      className={cn("size-3 shrink-0", presentation.toneClassName)}
    />
  );
}

function PullRequestSurfaceIcon({
  surface,
  environmentId,
  seed,
}: {
  surface: Extract<RightPanelSurface, { kind: "pull-request" }>;
  environmentId: EnvironmentId | null;
  seed: PullRequestTabStatusSeed | undefined;
}) {
  const m = useMessages();
  const resolvedEnvironmentId =
    (surface.environmentId as EnvironmentId | undefined) ?? environmentId;
  const projects = useProjects();
  const project = projects.find(
    (entry) => entry.environmentId === resolvedEnvironmentId && entry.id === surface.projectId,
  );
  const configs = useServerConfigs();
  const capabilities =
    resolvedEnvironmentId === null
      ? undefined
      : configs.get(resolvedEnvironmentId)?.environment.capabilities;
  const reference = resolvePullRequestReferenceHost(
    {
      projectId: surface.projectId as ProjectId,
      ...(capabilities !== undefined && surface.host ? { host: surface.host } : {}),
      repository: surface.repository,
      number: surface.number,
    },
    capabilities === undefined ? undefined : project?.repositoryIdentity,
  );
  const observationReference = pullRequestObservationReference(
    reference,
    project?.repositoryIdentity,
  );
  const hasLinkedSnapshot = useHasSavedPullRequestSummary(
    resolvedEnvironmentId,
    observationReference,
  );
  useEnvironmentQuery(
    resolvedEnvironmentId === null || capabilities === undefined || hasLinkedSnapshot
      ? null
      : pullRequestEnvironment.detail({
          environmentId: resolvedEnvironmentId,
          input: { ...reference, allowStale: false },
        }),
  );
  const summary = useSharedPullRequestSummary(
    resolvedEnvironmentId,
    capabilities === undefined ? null : reference,
    { restoreDetail: true },
  );
  const status = summary ?? seed ?? null;
  if (status === null) {
    return <PullRequestGlyph.pullRequest className="size-3 shrink-0 text-muted-foreground" />;
  }
  const presentation = resolvePullRequestState(
    {
      state: status.state,
      isDraft: status.isDraft ?? seed?.isDraft ?? false,
    },
    m,
  );
  return <presentation.Icon className={cn("size-3 shrink-0", presentation.toneClassName)} />;
}

function SortableTabList(props: { surfaces: readonly RightPanelSurface[]; children: ReactNode }) {
  const surfaceIds = props.surfaces.map((surface) => surface.id);
  return (
    <SortableContext items={surfaceIds} strategy={horizontalListSortingStrategy}>
      {props.children}
    </SortableContext>
  );
}

interface RightPanelTabHandlers {
  onKeepFile: (relativePath: string) => void;
  onActivate: (surface: RightPanelSurface, extendSelection: boolean) => void;
  onClose: (surface: RightPanelSurface) => void;
  onAuxClick: (event: ReactMouseEvent, surface: RightPanelSurface) => void;
  onContextMenu: (event: ReactMouseEvent, surface: RightPanelSurface) => void;
  onStartRename: (surfaceId: string) => void;
  onFinishRename: (surfaceId: string, title: string) => void;
}

// Chromium on Linux only suppresses primary-selection paste when mouseup is cancelled.
function preventTabMiddleButtonDefault(event: ReactMouseEvent) {
  if (event.button !== 1) return;
  event.preventDefault();
}

// Stable handlers and per-tab values let the compiler reuse tabs across parent renders.
function RightPanelTab(
  props: RightPanelTabHandlers & {
    surface: RightPanelSurface;
    dragDisabled: boolean;
    active: boolean;
    selected: boolean;
    isDraggedPeer: boolean;
    pending: boolean;
    title: string;
    audio: TabAudioState;
    audioRuntimeTabId: string | null;
    previewUrl: string | null;
    previewCapturedUrl: string | null;
    theme: "light" | "dark";
    environmentId: EnvironmentId | null;
    pullRequestStatusSeed: PullRequestTabStatusSeed | undefined;
    subagentsStatus?: "approval" | "user_input" | "running" | null | undefined;
    renaming: boolean;
    canRename: boolean;
    ownsDesktopTitleBar: boolean;
  },
) {
  const gt = useGT();
  const messages = useMessages();
  const {
    surface,
    audio,
    audioRuntimeTabId,
    onActivate,
    onKeepFile,
    onClose,
    onAuxClick,
    onContextMenu,
    onStartRename,
    onFinishRename,
  } = props;
  const { listeners, setNodeRef, isDragging } = useSortable({
    id: surface.id,
    disabled: props.dragDisabled,
  });
  const pointerDownActivatedRef = useRef(false);
  const clearPointerDownCleanupRef = useRef<(() => void) | null>(null);
  const resetPointerDownActivation = () => {
    pointerDownActivatedRef.current = false;
    clearPointerDownCleanupRef.current?.();
    clearPointerDownCleanupRef.current = null;
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cleans up document pointerup/cancel listeners and timeout if a tab unmounts mid-press
  useEffect(() => resetPointerDownActivation, []);
  const activateOnPointerDown = (event: ReactPointerEvent<HTMLElement>) => {
    resetPointerDownActivation();
    if (
      props.renaming ||
      props.active ||
      props.selected ||
      event.pointerType === "touch" ||
      !event.isPrimary ||
      event.button !== 0 ||
      event.shiftKey ||
      event.metaKey ||
      event.ctrlKey ||
      event.altKey
    ) {
      return;
    }
    pointerDownActivatedRef.current = true;
    const ownerDocument = event.currentTarget.ownerDocument;
    let clearTimer: ReturnType<typeof setTimeout> | null = null;
    const scheduleReset = () => {
      ownerDocument.removeEventListener("pointerup", scheduleReset, true);
      ownerDocument.removeEventListener("pointercancel", scheduleReset, true);
      clearTimer = setTimeout(() => {
        clearTimer = null;
        pointerDownActivatedRef.current = false;
        clearPointerDownCleanupRef.current = null;
      }, 0);
    };
    ownerDocument.addEventListener("pointerup", scheduleReset, true);
    ownerDocument.addEventListener("pointercancel", scheduleReset, true);
    clearPointerDownCleanupRef.current = () => {
      ownerDocument.removeEventListener("pointerup", scheduleReset, true);
      ownerDocument.removeEventListener("pointercancel", scheduleReset, true);
      if (clearTimer !== null) {
        clearTimeout(clearTimer);
        clearTimer = null;
      }
    };
    onActivate(surface, false);
  };
  const handleActivateClick = (event: ReactMouseEvent<HTMLElement>) => {
    if (pointerDownActivatedRef.current) {
      resetPointerDownActivation();
      if (!event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey) {
        return;
      }
    }
    onActivate(surface, event.shiftKey);
  };
  const sideChatShellAtom =
    surface.kind === "thread" && props.environmentId !== null
      ? environmentThreadShells.quietThreadShellAtom(
          scopeThreadRef(props.environmentId, surface.threadId),
        )
      : NO_THREAD_SHELL;
  const sideChatTitle = useAtomValue(sideChatShellAtom, selectSideChatTabTitle);
  const title = sideChatTitle ?? props.title;
  const sideChatState = useAtomValue(sideChatShellAtom, sideChatTabState);
  const subagentsTabState =
    surface.kind !== "subagents" ||
    props.subagentsStatus === null ||
    props.subagentsStatus === undefined
      ? null
      : props.subagentsStatus === "approval"
        ? "needs approval"
        : props.subagentsStatus === "user_input"
          ? "needs input"
          : "running";
  const tabActivityState = sideChatState ?? subagentsTabState;
  const content = (
    <>
      <PanelTabCloseButton label={gt`Close ${{ title }}`} onClick={() => onClose(surface)}>
        <SurfaceIcon
          surface={surface}
          previewUrl={props.previewUrl}
          previewCapturedUrl={props.previewCapturedUrl}
          theme={props.theme}
          environmentId={props.environmentId}
          pullRequestStatusSeed={props.pullRequestStatusSeed}
          subagentsStatus={props.subagentsStatus}
        />
        {props.pending ? (
          <span
            className="absolute -right-0.5 -bottom-0.5 size-1.5 rounded-full bg-current"
            aria-hidden
          />
        ) : null}
      </PanelTabCloseButton>
      {audio === "none" || !audioRuntimeTabId ? null : (
        <SharedTooltipTrigger
          render={
            <button
              type="button"
              className="cursor-pointer flex size-4 shrink-0 items-center justify-center rounded-sm hover:bg-muted"
              aria-label={audio === "muted" ? gt`Unmute ${{ title }}` : gt`Mute ${{ title }}`}
              onPointerDown={(event) => event.stopPropagation()}
              onClick={(event) => {
                event.stopPropagation();
                void previewBridge
                  ?.setAudioMuted(audioRuntimeTabId, audio !== "muted")
                  .catch(() => undefined);
              }}
            >
              {audio === "muted" ? (
                <VolumeOffIcon className="size-3" />
              ) : (
                <Volume2Icon className="size-3" />
              )}
            </button>
          }
          label={audio === "muted" ? gt`Unmute tab` : gt`Mute tab`}
        />
      )}
      {props.renaming ? (
        <input
          aria-label={gt`Device tab name`}
          dir={textDirection(title) ?? "auto"}
          className="w-24 min-w-0 rounded-sm bg-background px-1 outline-none ring-1 ring-inset ring-ring"
          defaultValue={title}
          ref={(element) => {
            element?.focus();
            element?.select();
          }}
          onInput={(event) => {
            event.currentTarget.dir = textDirection(event.currentTarget.value) ?? "auto";
          }}
          onBlur={(event) => onFinishRename(surface.id, event.currentTarget.value)}
          onKeyDown={(event) => {
            event.stopPropagation();
            if (event.nativeEvent.isComposing || event.keyCode === 229) return;
            if (event.key === "Enter") event.currentTarget.blur();
            if (event.key === "Escape") {
              event.currentTarget.value = title;
              event.currentTarget.blur();
            }
          }}
        />
      ) : (
        <SharedTooltipTrigger
          render={
            <button
              type="button"
              onDoubleClick={(event) => {
                if (!event.shiftKey && isPreviewFileSurface(surface)) {
                  onKeepFile(surface.relativePath);
                }
                if (!event.shiftKey && surface.kind === "device" && props.canRename) {
                  onStartRename(surface.id);
                }
              }}
              className="cursor-pointer flex min-w-0 items-center before:absolute before:inset-x-0 before:-inset-y-1.5 before:-z-10 before:rounded-md"
              aria-pressed={props.active || props.selected}
              aria-label={
                tabActivityState === null
                  ? undefined
                  : gt`${{ title }}, ${{ state: messages(SIDE_CHAT_STATE_LABELS[tabActivityState]) }}`
              }
              onPointerEnter={
                props.active ? undefined : () => preloadRightPanelSurface(surface.kind)
              }
              onFocus={props.active ? undefined : () => preloadRightPanelSurface(surface.kind)}
              onKeyDown={resetPointerDownActivation}
              onClick={handleActivateClick}
            >
              <span
                className={cn("truncate", isPreviewFileSurface(surface) && "italic")}
                dir={
                  sideChatTitle === null && surface.kind !== "device"
                    ? "auto"
                    : textDirection(title)
                }
              >
                {title}
              </span>
            </button>
          }
          label={
            surface.kind === "device" ? (
              <DeviceTabTooltip
                surface={surface}
                environmentId={props.environmentId}
                title={title}
              />
            ) : sideChatTitle === null ? (
              title
            ) : (
              <div dir={textDirection(title)}>{title}</div>
            )
          }
        />
      )}
    </>
  );
  return (
    <div
      data-right-panel-tab-id={surface.id}
      data-active-tab={props.active}
      data-selected-tab={props.selected || undefined}
      onClick={(event) => {
        if (event.target === event.currentTarget) handleActivateClick(event);
      }}
      onMouseDown={preventTabMiddleButtonDefault}
      onMouseUp={preventTabMiddleButtonDefault}
      onAuxClick={(event) => onAuxClick(event, surface)}
      onContextMenu={(event) => onContextMenu(event, surface)}
      {...listeners}
      onPointerDown={(event) => {
        activateOnPointerDown(event);
        listeners?.onPointerDown?.(event);
      }}
      ref={setNodeRef}
      className={cn(
        "cursor-pointer group/tab relative isolate flex h-7 max-w-36 shrink-0 items-center gap-0.5 rounded-md pr-2 pl-1.5 text-xs",
        props.ownsDesktopTitleBar && "[-webkit-app-region:no-drag]",
        props.active
          ? "bg-accent text-foreground"
          : "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
        props.selected &&
          "bg-primary/15 text-foreground ring-1 ring-inset ring-primary/50 hover:bg-primary/20",
        (props.active || props.selected) &&
          "forced-colors:outline-2 forced-colors:outline-solid forced-colors:-outline-offset-2",
        (isDragging || props.isDraggedPeer) && "opacity-40",
      )}
    >
      {content}
    </div>
  );
}

const SINGLE_PANE_PLACEMENT: RightPanelPanePlacement = {
  touchesTopEdge: true,
  touchesLeftEdge: true,
  isTopRightCorner: true,
};

function DropTargetOverlay({ target }: { readonly target: TabDropTarget | null }) {
  if (!target || (target.kind !== "edge" && target.kind !== "center")) return null;
  const positionClass =
    target.kind === "center"
      ? "inset-1"
      : target.edge === "left"
        ? "inset-y-1 left-1 w-[calc(50%-0.25rem)]"
        : target.edge === "right"
          ? "inset-y-1 right-1 w-[calc(50%-0.25rem)]"
          : target.edge === "top"
            ? "inset-x-1 top-1 h-[calc(50%-0.25rem)]"
            : "inset-x-1 bottom-1 h-[calc(50%-0.25rem)]";
  return (
    <div
      aria-hidden
      data-right-panel-drop-preview={target.kind === "edge" ? target.edge : "center"}
      className={cn(
        "pointer-events-none absolute z-30 rounded-md border-2 border-primary/60 bg-primary/15 transition-all",
        positionClass,
      )}
    />
  );
}

function RightPanelPane(props: {
  readonly rootProps: RightPanelTabsProps;
  readonly pane: RightPanelPaneNode;
  readonly paneSurfaces: readonly RightPanelSurface[];
  readonly placement: RightPanelPanePlacement;
  readonly isSplit: boolean;
  readonly isFocusedPane: boolean;
  readonly ownsDesktopTitleBar: boolean;
  readonly resolvedTheme: "light" | "dark";
  readonly browserProfiles: ReadonlyArray<{ readonly id: string; readonly name: string }>;
  readonly addSurfaceActions: ReadonlyArray<{
    readonly label: string;
    readonly icon: React.ComponentType<{ className?: string }>;
    readonly shortcut: string;
    readonly available: boolean;
    readonly disabledReason: string;
    readonly onPreload?: () => void;
    readonly onClick: () => void;
  }>;
  readonly canAddSurface: boolean;
  readonly addSurfaceMenuOpen: boolean;
  readonly onAddSurfaceMenuOpenChange: (open: boolean) => void;
  readonly addSurfaceTriggerRef: RefObject<HTMLButtonElement | null>;
  readonly addSurfaceShortcutLabel: string | null;
  readonly onAddSurfaceMenuKeyDown: (event: ReactKeyboardEvent<HTMLDivElement>) => void;
  readonly selectedIds: readonly string[];
  readonly hasSelection: boolean;
  readonly onClearSelection: () => void;
  readonly activeDrag: ActiveTabDrag | null;
  readonly dropTarget: TabDropTarget | null;
  readonly renamingDevice: string | null;
  readonly onActivateTab: (surface: RightPanelSurface, extendSelection: boolean) => void;
  readonly onKeepFileTab: (relativePath: string) => void;
  readonly onCloseTab: (surface: RightPanelSurface) => void;
  readonly onTabAuxClick: (event: ReactMouseEvent, surface: RightPanelSurface) => void;
  readonly onTabContextMenu: (
    event: ReactMouseEvent,
    surface: RightPanelSurface,
    paneSurfaces: readonly RightPanelSurface[],
  ) => void;
  readonly onStartRenameTab: (surfaceId: string) => void;
  readonly onFinishRenameTab: (surfaceId: string, title: string) => void;
  readonly content: ReactNode;
}) {
  const gt = useGT();
  const messages = useMessages();
  const {
    rootProps,
    pane,
    paneSurfaces,
    placement,
    isSplit,
    isFocusedPane,
    ownsDesktopTitleBar,
    resolvedTheme,
    browserProfiles,
    addSurfaceActions,
    canAddSurface,
    addSurfaceMenuOpen,
    onAddSurfaceMenuOpenChange,
    addSurfaceTriggerRef,
    addSurfaceShortcutLabel,
    onAddSurfaceMenuKeyDown,
    selectedIds,
    hasSelection,
    onClearSelection,
    activeDrag,
    dropTarget,
    renamingDevice,
    onActivateTab,
    onKeepFileTab,
    onCloseTab,
    onTabAuxClick,
    onTabContextMenu,
    onStartRenameTab,
    onFinishRenameTab,
    content,
  } = props;

  const tabListRef = useRef<HTMLDivElement>(null);
  const scrollControlsRef = useRef<HTMLDivElement>(null);
  const titlebarRowRef = useRef<HTMLDivElement>(null);
  const titlebarControlsRef = useRef<HTMLDivElement>(null);
  const [tabScrollState, setTabScrollState] = useState({
    hasOverflow: false,
    canScrollLeft: false,
    canScrollRight: false,
  });
  const [paneSize, setPaneSize] = useState({ width: 0, height: 0 });
  const [wcoNeedsStackedTabs, setWcoNeedsStackedTabs] = useState(false);
  const ownsPaneTitleBar = ownsDesktopTitleBar && placement.touchesTopEdge;
  const paneDropTarget =
    dropTarget && dropTarget.kind !== "invalid" && dropTarget.paneId === pane.id
      ? dropTarget
      : null;
  const draggedIds = activeDrag ? new Set(activeDrag.movingIds) : null;

  const updateTabScrollState = (viewport: HTMLDivElement, availableWidth: number) => {
    const hasOverflow = viewport.scrollWidth - availableWidth > TAB_SCROLL_EDGE_TOLERANCE;
    const canScrollLeft = hasOverflow && viewport.scrollLeft > TAB_SCROLL_EDGE_TOLERANCE;
    const canScrollRight =
      hasOverflow &&
      viewport.scrollLeft + viewport.clientWidth < viewport.scrollWidth - TAB_SCROLL_EDGE_TOLERANCE;
    setTabScrollState((current) => {
      if (
        current.hasOverflow === hasOverflow &&
        current.canScrollLeft === canScrollLeft &&
        current.canScrollRight === canScrollRight
      ) {
        return current;
      }
      return { hasOverflow, canScrollLeft, canScrollRight };
    });
  };

  const scrollTabs = (direction: -1 | 1) => {
    const viewport = tabScrollViewport(tabListRef.current);
    if (!viewport) return;
    const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    viewport.scrollBy({
      left: direction * Math.max(120, viewport.clientWidth * 0.75),
      behavior: reduceMotion ? "auto" : "smooth",
    });
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls the active tab DOM node into view after it changes or the tab strip starts overflowing
  useEffect(() => {
    if (!pane.activeSurfaceId || !tabScrollState.hasOverflow) return;
    const activeTab = tabListRef.current?.querySelector<HTMLElement>("[data-active-tab='true']");
    activeTab?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [pane.activeSurfaceId, tabScrollState.hasOverflow]);

  const attachPane = (node: HTMLDivElement | null) => {
    if (!node) return;
    const measure = () => {
      const width = node.clientWidth;
      const height = node.clientHeight;
      setPaneSize((current) =>
        current.width === width && current.height === height ? current : { width, height },
      );
      if (ownsPaneTitleBar && placement.isTopRightCorner && node.closest(".wco") !== null) {
        const titlebarEl = titlebarRowRef.current;
        const paddingRight = titlebarEl
          ? Number.parseFloat(getComputedStyle(titlebarEl).paddingRight) || 0
          : 0;
        const controlsWidth = titlebarControlsRef.current?.offsetWidth ?? 0;
        const remainingForTabs = width - paddingRight - controlsWidth - 16;
        const shouldStack = width > 0 && remainingForTabs < 120;
        setWcoNeedsStackedTabs((current) => (current === shouldStack ? current : shouldStack));
      } else {
        setWcoNeedsStackedTabs((current) => (current ? false : current));
      }
    };
    const targets: Element[] = [node];
    if (titlebarControlsRef.current) targets.push(titlebarControlsRef.current);
    const stop = observeResize(targets, measure);
    measure();
    return stop;
  };

  const attachTabStrip = (strip: HTMLDivElement | null) => {
    const list = strip?.querySelector<HTMLDivElement>("[data-right-panel-tab-list]");
    const viewport = tabScrollViewport(list ?? null);
    if (!strip || !list || !viewport) return;
    tabListRef.current = list;

    const update = () => {
      // Measure the scroll viewport itself (not the outer strip that also contains split buttons),
      // adding back the scroll-arrows group width when visible so toggling arrows never oscillates.
      const scrollControlsWidth = scrollControlsRef.current?.offsetWidth ?? 0;
      const availableWidth = viewport.clientWidth + scrollControlsWidth;
      updateTabScrollState(viewport, availableWidth);
    };
    const handleWheel = (event: WheelEvent) => {
      if (event.ctrlKey || Math.abs(event.deltaX) >= Math.abs(event.deltaY)) return;
      let delta = event.deltaY;
      if (event.deltaMode === WheelEvent.DOM_DELTA_LINE) delta *= 16;
      if (event.deltaMode === WheelEvent.DOM_DELTA_PAGE) delta *= viewport.clientWidth;

      const previousScrollLeft = viewport.scrollLeft;
      viewport.scrollLeft += delta;
      if (viewport.scrollLeft === previousScrollLeft) return;
      event.preventDefault();
      update();
    };

    const contentEl = viewport.firstElementChild;
    const stopObserving = observeResize(
      contentEl ? [strip, viewport, contentEl] : [strip, viewport],
      update,
    );
    viewport.addEventListener("scroll", update, { passive: true });
    viewport.addEventListener("wheel", handleWheel, { passive: false });
    update();

    return () => {
      tabListRef.current = null;
      stopObserving();
      viewport.removeEventListener("scroll", update);
      viewport.removeEventListener("wheel", handleWheel);
    };
  };

  const canSplitRight =
    rootProps.mode === "inline" &&
    rootProps.onSplitPane !== undefined &&
    paneSurfaces.length > 0 &&
    (paneSize.width === 0 || paneSize.width >= RIGHT_PANEL_MIN_PANE_PX * 2);
  const canSplitDown =
    rootProps.mode === "inline" &&
    rootProps.onSplitPane !== undefined &&
    paneSurfaces.length > 0 &&
    (paneSize.height === 0 || paneSize.height >= RIGHT_PANEL_MIN_PANE_PX * 2);
  // Collapse secondary split buttons and scroll arrows on narrow panes so tabs and "+" stay usable
  // (wheel/touch horizontal scrolling and tab context menu split actions remain available).
  const isNarrowPane = paneSize.width > 0 && paneSize.width < 260;
  const showHeaderSplitButtons =
    rootProps.mode === "inline" &&
    rootProps.onSplitPane !== undefined &&
    (paneSurfaces.length === 0 || !isNarrowPane);
  const showScrollArrows = tabScrollState.hasOverflow && !isNarrowPane;
  const stackTabStripBelowTitlebar =
    ownsPaneTitleBar && placement.isTopRightCorner && wcoNeedsStackedTabs;
  const tabStripOwnsTitleBar = ownsPaneTitleBar && !stackTabStripBelowTitlebar;

  const focusThisPane = () => {
    if (!isFocusedPane) {
      rootProps.onFocusPane?.(pane.id);
    }
  };

  const tabStripElement = (
    <div ref={attachTabStrip} className="flex h-full min-w-0 flex-1 items-center gap-1">
      <ScrollArea
        radius="none"
        hideScrollbars
        scrollFade
        className="min-w-0 flex-1"
        data-drag-region-clipped-no-drag={
          tabStripOwnsTitleBar && tabScrollState.hasOverflow ? "" : undefined
        }
        data-right-panel-tab-list
        onKeyDown={(event) => {
          if (!hasSelection || event.key !== "Escape" || event.defaultPrevented) return;
          event.preventDefault();
          event.stopPropagation();
          onClearSelection();
        }}
      >
        <div className="flex h-full w-max min-w-full items-center in-data-dragging-selection:overflow-x-clip">
          <div
            data-right-panel-tab-cluster
            className={cn(
              "flex h-full items-center gap-1",
              tabStripOwnsTitleBar && !tabScrollState.hasOverflow && "[-webkit-app-region:no-drag]",
            )}
          >
            <SortableTabList surfaces={paneSurfaces}>
              {paneSurfaces.map((surface) => {
                const previewTabId = previewTabIdOf(surface, rootProps.previewSessions);
                const favicon = previewFaviconOf(
                  surface,
                  rootProps.previewSessions,
                  rootProps.desktopByTabId,
                );
                const isDropBefore =
                  paneDropTarget?.kind === "tab" &&
                  paneDropTarget.surfaceId === surface.id &&
                  paneDropTarget.placement === "before";
                const isDropAfter =
                  paneDropTarget?.kind === "tab" &&
                  paneDropTarget.surfaceId === surface.id &&
                  paneDropTarget.placement === "after";
                return (
                  <div
                    key={surface.id}
                    className={cn(
                      "relative flex items-center",
                      isDropBefore &&
                        "before:pointer-events-none before:absolute before:inset-y-0.5 before:-left-0.5 before:z-20 before:w-0.5 before:rounded-full before:bg-primary",
                      isDropAfter &&
                        "after:pointer-events-none after:absolute after:inset-y-0.5 after:-right-0.5 after:z-20 after:w-0.5 after:rounded-full after:bg-primary",
                    )}
                  >
                    <RightPanelTab
                      surface={surface}
                      dragDisabled={
                        (!rootProps.onMoveSurfaces && !rootProps.onMoveSurfacesToPane) ||
                        renamingDevice === surface.id
                      }
                      active={surface.id === pane.activeSurfaceId}
                      selected={selectedIds.includes(surface.id)}
                      isDraggedPeer={
                        draggedIds !== null &&
                        draggedIds.has(surface.id) &&
                        activeDrag?.surface.id !== surface.id
                      }
                      pending={rootProps.pendingSurfaceIds.has(surface.id)}
                      title={surfaceTitle(
                        surface,
                        rootProps.previewSessions,
                        rootProps.terminalLabelsById,
                        messages,
                      )}
                      audio={tabAudioState(
                        previewTabId ? (rootProps.desktopByTabId[previewTabId] ?? null) : null,
                      )}
                      audioRuntimeTabId={
                        previewTabId
                          ? (rootProps.previewRuntimeTabId?.(previewTabId) ?? null)
                          : null
                      }
                      previewUrl={favicon.url}
                      previewCapturedUrl={favicon.capturedUrl}
                      theme={resolvedTheme}
                      environmentId={rootProps.environmentId}
                      pullRequestStatusSeed={rootProps.pullRequestStatusSeeds?.[surface.id]}
                      subagentsStatus={rootProps.subagentsStatus}
                      renaming={renamingDevice === surface.id}
                      canRename={rootProps.onRenameDevice !== undefined}
                      ownsDesktopTitleBar={tabStripOwnsTitleBar}
                      onActivate={onActivateTab}
                      onKeepFile={onKeepFileTab}
                      onClose={onCloseTab}
                      onAuxClick={onTabAuxClick}
                      onContextMenu={(event, target) =>
                        onTabContextMenu(event, target, paneSurfaces)
                      }
                      onStartRename={onStartRenameTab}
                      onFinishRename={onFinishRenameTab}
                    />
                  </div>
                );
              })}
            </SortableTabList>
            {rootProps.open !== false && canAddSurface ? (
              <Menu open={addSurfaceMenuOpen} onOpenChange={onAddSurfaceMenuOpenChange}>
                <SharedTooltipTrigger
                  render={
                    <MenuTrigger
                      ref={addSurfaceTriggerRef}
                      render={
                        <Button
                          aria-label={gt`Add panel surface`}
                          className="shrink-0"
                          size="icon-xs"
                          variant="ghost-muted"
                        />
                      }
                    />
                  }
                  label={
                    addSurfaceShortcutLabel
                      ? gt`Add panel surface (${{ shortcut: addSurfaceShortcutLabel }})`
                      : gt`Add panel surface`
                  }
                  side="bottom"
                  disabled={addSurfaceMenuOpen}
                >
                  <Plus className="size-3.5" />
                </SharedTooltipTrigger>
                <MenuPopup
                  align="start"
                  side="bottom"
                  sideOffset={6}
                  onKeyDownCapture={onAddSurfaceMenuKeyDown}
                >
                  {addSurfaceActions.map((action) => {
                    const Icon = action.icon;
                    if (action.label === "Browser" && action.available) {
                      return (
                        <MenuSub key={action.label}>
                          <MenuSubTrigger
                            className="[&>svg:last-child]:ms-0"
                            aria-keyshortcuts={action.shortcut}
                            onClick={(event) => {
                              const pointerType =
                                "pointerType" in event.nativeEvent &&
                                typeof event.nativeEvent.pointerType === "string"
                                  ? event.nativeEvent.pointerType
                                  : undefined;
                              if (!shouldOpenDefaultBrowserProfileFromMenuClick(pointerType))
                                return;
                              onAddSurfaceMenuOpenChange(false);
                              action.onClick();
                            }}
                          >
                            <Icon />
                            {messages(action.label)}
                            <MenuShortcut>{action.shortcut}</MenuShortcut>
                          </MenuSubTrigger>
                          <MenuSubPopup className="max-w-56">
                            {browserProfiles.map((profile) => (
                              <MenuItem
                                key={profile.id}
                                onClick={() => rootProps.onAddBrowserInProfile(profile.id)}
                              >
                                <span
                                  className="min-w-0 truncate"
                                  dir={textDirection(profile.name)}
                                >
                                  {profile.name}
                                </span>
                              </MenuItem>
                            ))}
                          </MenuSubPopup>
                        </MenuSub>
                      );
                    }
                    return (
                      <SurfaceMenuItem
                        key={action.label}
                        available={action.available}
                        disabledReason={action.disabledReason}
                        shortcut={action.shortcut}
                        {...(action.onPreload ? { onPreload: action.onPreload } : {})}
                        onClick={action.onClick}
                      >
                        <Icon />
                        {messages(action.label)}
                      </SurfaceMenuItem>
                    );
                  })}
                </MenuPopup>
              </Menu>
            ) : null}
          </div>
        </div>
      </ScrollArea>
      {showScrollArrows ? (
        <div
          ref={scrollControlsRef}
          className="flex shrink-0 items-center gap-0.5 [-webkit-app-region:no-drag]"
          role="group"
          aria-label={gt`Scroll panel tabs`}
        >
          <SharedTooltipTrigger
            render={
              <span className="inline-flex">
                <Button
                  aria-label={gt`Scroll tabs left`}
                  disabled={!tabScrollState.canScrollLeft}
                  onClick={() => scrollTabs(-1)}
                  size="icon-xs"
                  variant="ghost"
                >
                  <ChevronLeft />
                </Button>
              </span>
            }
            label={
              <>
                <T>Scroll tabs left</T>
              </>
            }
          />
          <SharedTooltipTrigger
            render={
              <span className="inline-flex">
                <Button
                  aria-label={gt`Scroll tabs right`}
                  disabled={!tabScrollState.canScrollRight}
                  onClick={() => scrollTabs(1)}
                  size="icon-xs"
                  variant="ghost"
                >
                  <ChevronRight />
                </Button>
              </span>
            }
            label={
              <>
                <T>Scroll tabs right</T>
              </>
            }
          />
        </div>
      ) : null}
      {showHeaderSplitButtons ? (
        <div className="flex shrink-0 items-center gap-0.5 [-webkit-app-region:no-drag]">
          {paneSurfaces.length > 0 ? (
            <>
              <SharedTooltipTrigger
                render={
                  <Button
                    aria-label={gt`Split pane right`}
                    disabled={!canSplitRight}
                    onClick={() => rootProps.onSplitPane?.(pane.id, "right")}
                    size="icon-xs"
                    variant="ghost-muted"
                  >
                    <Columns2 className="size-3.5" />
                  </Button>
                }
                label={gt`Split right`}
                side="bottom"
              />
              <SharedTooltipTrigger
                render={
                  <Button
                    aria-label={gt`Split pane down`}
                    disabled={!canSplitDown}
                    onClick={() => rootProps.onSplitPane?.(pane.id, "bottom")}
                    size="icon-xs"
                    variant="ghost-muted"
                  >
                    <Rows2 className="size-3.5" />
                  </Button>
                }
                label={gt`Split down`}
                side="bottom"
              />
            </>
          ) : isSplit && rootProps.onClosePane ? (
            <SharedTooltipTrigger
              render={
                <Button
                  aria-label={gt`Close split pane`}
                  onClick={() => rootProps.onClosePane?.(pane.id)}
                  size="icon-xs"
                  variant="ghost-muted"
                >
                  <X className="size-3.5" />
                </Button>
              }
              label={gt`Close split pane`}
              side="bottom"
            />
          ) : null}
        </div>
      ) : null}
    </div>
  );

  return (
    <div
      ref={attachPane}
      data-right-panel-pane={pane.id}
      data-right-panel-focused-pane={isFocusedPane ? "true" : undefined}
      onPointerDownCapture={focusThisPane}
      onFocusCapture={focusThisPane}
      className={cn(
        "relative flex h-full min-h-0 w-full min-w-0 flex-1 flex-col",
        isSplit && isFocusedPane && "ring-1 ring-inset ring-primary/25",
      )}
    >
      <div
        ref={titlebarRowRef}
        className={cn(
          "flex shrink-0 items-center gap-1 pl-2",
          placement.touchesTopEdge
            ? "h-[var(--workspace-topbar-height)] min-h-[var(--workspace-topbar-height)]"
            : "h-9 min-h-9 border-b border-border/60",
          placement.isTopRightCorner
            ? rootProps.mode === "inline" && !rootProps.layoutControls
              ? "pr-28"
              : "pr-3"
            : "pr-2",
          ownsPaneTitleBar && "drag-region",
          ownsPaneTitleBar &&
            placement.isTopRightCorner &&
            "wco:pr-(--workspace-native-controls-inset)",
          rootProps.mode === "inline" &&
            rootProps.maximized &&
            placement.touchesTopEdge &&
            placement.touchesLeftEdge &&
            COLLAPSED_SIDEBAR_TITLEBAR_INSET_CLASS,
          !stackTabStripBelowTitlebar && paneDropTarget?.kind === "tabbar" && "bg-primary/10",
          stackTabStripBelowTitlebar && "justify-end",
        )}
        data-right-panel-tabbar={stackTabStripBelowTitlebar ? undefined : ""}
      >
        {stackTabStripBelowTitlebar ? null : tabStripElement}
        <div ref={titlebarControlsRef} className="flex shrink-0 items-center">
          {placement.isTopRightCorner ? rootProps.layoutControls : null}
          {ownsPaneTitleBar && placement.isTopRightCorner && !rootProps.layoutControls ? (
            <span aria-hidden className="hidden w-24 shrink-0 wco:block" />
          ) : null}
        </div>
        {ownsPaneTitleBar && placement.isTopRightCorner ? (
          <span
            aria-hidden
            className="pointer-events-none fixed top-[var(--workspace-controls-top)] right-[var(--workspace-controls-right)] h-[var(--workspace-topbar-height)] w-28 [-webkit-app-region:no-drag]"
          />
        ) : null}
      </div>
      {stackTabStripBelowTitlebar ? (
        <div
          className={cn(
            "flex h-9 min-h-9 shrink-0 items-center gap-1 border-b border-border/60 px-2",
            paneDropTarget?.kind === "tabbar" && "bg-primary/10",
          )}
          data-right-panel-tabbar=""
          data-right-panel-stacked-tabbar="true"
        >
          {tabStripElement}
        </div>
      ) : null}
      {/* Positioned for the document panels kept behind the selected tab. */}
      <div className="relative flex min-h-0 flex-1 flex-col" data-right-panel-surface-content>
        {pane.activeSurfaceId === null ? (
          <RightPanelEmptyState
            open={(rootProps.open ?? true) && isFocusedPane}
            onAddBrowser={rootProps.onAddBrowser}
            onAddBrowserInProfile={rootProps.onAddBrowserInProfile}
            browserProfiles={browserProfiles}
            onAddTerminal={rootProps.onAddTerminal}
            onAddDiff={rootProps.onAddDiff}
            onAddFiles={rootProps.onAddFiles}
            onAddPullRequest={rootProps.onAddPullRequest}
            onAddPullRequests={rootProps.onAddPullRequests}
            onAddDevice={rootProps.onAddDevice}
            onAddSubagents={rootProps.onAddSubagents}
            onAddSideChat={rootProps.onAddSideChat}
            browserAvailable={rootProps.browserAvailable}
            terminalAvailable={rootProps.terminalAvailable}
            diffAvailable={rootProps.diffAvailable}
            filesAvailable={rootProps.filesAvailable}
            pullRequestAvailable={rootProps.pullRequestAvailable}
            pullRequestsAvailable={rootProps.pullRequestsAvailable}
            deviceAvailable={rootProps.deviceAvailable}
            subagentsAvailable={rootProps.subagentsAvailable === true}
            sideChatAvailable={rootProps.sideChatAvailable === true}
            sideChatDisabledReason={rootProps.sideChatDisabledReason ?? null}
          />
        ) : (
          <div
            className={cn(
              "relative flex min-h-0 flex-1 flex-col",
              activeDrag !== null && "pointer-events-none",
            )}
          >
            {content}
          </div>
        )}
        <DropTargetOverlay target={paneDropTarget} />
      </div>
    </div>
  );
}

export function RightPanelTabs({ ref, ...props }: RightPanelTabsProps) {
  const gt = useGT();
  const messages = useMessages();
  const surfacesById = new Map<string, RightPanelSurface>(
    props.surfaces.map((surface) => [surface.id, surface]),
  );
  // Always keep the real layout for pane ownership, bulk closes, selection, and focus;
  // narrow `mode === "sheet"` only flattens rendering, never erasing real split structure.
  const resolvedLayout = resolveRightPanelLayout({
    isOpen: props.open ?? true,
    surfaces: [...props.surfaces],
    activeSurfaceId: props.activeSurfaceId,
    ...(props.layout ? { layout: props.layout } : {}),
    ...(props.focusedPaneId ? { focusedPaneId: props.focusedPaneId } : {}),
  });
  const focusedPane =
    resolvedLayout.panes.find((pane) => pane.id === resolvedLayout.focusedPaneId) ??
    resolvedLayout.panes[0]!;
  const focusedSurface = focusedPane.activeSurfaceId
    ? (surfacesById.get(focusedPane.activeSurfaceId) ?? null)
    : null;
  const ownsDesktopTitleBar = isElectron && props.mode === "inline";
  const browserProfiles = useBrowserDefaults().profiles;
  const { resolvedTheme } = useTheme();
  const panelBodyRef = useRef<HTMLDivElement>(null);
  const addTriggerRefsByPane = useRef(new Map<string, RefObject<HTMLButtonElement | null>>());
  const getAddTriggerRef = (paneId: string) => {
    let existing = addTriggerRefsByPane.current.get(paneId);
    if (!existing) {
      existing = { current: null };
      addTriggerRefsByPane.current.set(paneId, existing);
    }
    return existing;
  };
  const [renamingDevice, setRenamingDevice] = useState<string | null>(null);
  const [selection, setSelection] = useState<{
    scope: RightPanelTabsProps["selectionScope"];
    paneId: string;
    anchorId: string;
    endId: string;
  } | null>(null);
  const [addSurfaceMenuPaneId, setAddSurfaceMenuPaneId] = useState<string | null>(null);
  const [activeDrag, setActiveDrag] = useState<ActiveTabDrag | null>(null);
  const [dropTarget, setDropTarget] = useState<TabDropTarget | null>(null);
  const activeDragRef = useRef<ActiveTabDrag | null>(null);
  const dropTargetRef = useRef<TabDropTarget | null>(null);
  const pointerShieldReleaseRef = useRef<(() => void) | null>(null);
  const sensorCancelRef = useRef<(() => void) | null>(null);
  const latestPointerRef = useRef<{ readonly x: number; readonly y: number } | null>(null);
  const mountedRef = useRef(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tracks mounted state and cleans up active sensor + pointer shield if unmounted mid-drag
  useLayoutEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      sensorCancelRef.current?.();
      sensorCancelRef.current = null;
      latestPointerRef.current = null;
      pointerShieldReleaseRef.current?.();
      pointerShieldReleaseRef.current = null;
    };
  }, []);

  const sensorOptions = useRef<TabPointerSensorOptions>({
    ...TAB_POINTER_SENSOR_OPTIONS,
    onSensorLifecycle: (cancel) => {
      sensorCancelRef.current = cancel;
    },
    onPointerCoordinates: (coordinates) => {
      if (coordinates !== null) {
        latestPointerRef.current = coordinates;
      }
    },
  }).current;
  const sensors = useSensors(useSensor(TabPointerSensor, sensorOptions));

  const selectionPane = selection
    ? resolvedLayout.panes.find((pane) => pane.id === selection.paneId)
    : undefined;
  const selectionPaneSurfaces = selectionPane
    ? selectionPane.surfaceIds.flatMap((id) => {
        const entry = surfacesById.get(id);
        return entry ? [entry] : [];
      })
    : [];
  const anchorIndex = selection
    ? selectionPaneSurfaces.findIndex((surface) => surface.id === selection.anchorId)
    : -1;
  const endIndex = selection
    ? selectionPaneSurfaces.findIndex((surface) => surface.id === selection.endId)
    : -1;
  const hasSelection =
    selection !== null &&
    selectionPane !== undefined &&
    props.open !== false &&
    selection.scope === props.selectionScope &&
    selection.anchorId === selectionPane.activeSurfaceId &&
    anchorIndex >= 0 &&
    endIndex >= 0;
  if (selection !== null && !hasSelection) setSelection(null);
  const selectedSurfaces = hasSelection
    ? selectionPaneSurfaces.slice(
        Math.min(anchorIndex, endIndex),
        Math.max(anchorIndex, endIndex) + 1,
      )
    : [];
  const selectedIds: string[] = selectedSurfaces.map((surface) => surface.id);
  const selectionPaneId = hasSelection && selection ? selection.paneId : null;
  const clearSelection = useStableCallback(() => setSelection(null));
  useImperativeHandle(ref, () => ({
    closeSelectedTabs: () => {
      if (!hasSelection || selectionPaneId !== resolvedLayout.focusedPaneId) return false;
      props.onCloseSelectedSurfaces(selectedSurfaces);
      return true;
    },
    getFocusedPaneId: () => resolvedLayout.focusedPaneId,
  }));

  const addSurfaceActions = [
    {
      label: msg("Browser"),
      icon: Globe2,
      shortcut: "B",
      available: props.browserAvailable,
      disabledReason: messages(SURFACE_DISABLED_REASONS.browser),
      onClick: props.onAddBrowser,
    },
    {
      label: msg("Terminal"),
      icon: TerminalSquare,
      shortcut: "T",
      available: props.terminalAvailable,
      disabledReason: messages(SURFACE_DISABLED_REASONS.terminal),
      onClick: props.onAddTerminal,
    },
    {
      label: msg("Files"),
      icon: Files,
      shortcut: "F",
      available: props.filesAvailable,
      disabledReason: messages(SURFACE_DISABLED_REASONS.files),
      onClick: props.onAddFiles,
    },
    {
      label: msg("Diff"),
      icon: FileDiff,
      shortcut: "D",
      available: props.diffAvailable,
      disabledReason: messages(SURFACE_DISABLED_REASONS.diff),
      onClick: props.onAddDiff,
    },
    {
      label: msg("Pull request"),
      icon: PullRequestGlyph.pullRequest,
      shortcut: "P",
      available: props.pullRequestAvailable,
      disabledReason: messages(SURFACE_DISABLED_REASONS.pullRequest),
      onPreload: preloadPullRequestDetailPanel,
      onClick: props.onAddPullRequest,
    },
    {
      label: msg("Linked items"),
      icon: PullRequestGlyph.link,
      shortcut: "L",
      available: props.pullRequestsAvailable,
      disabledReason: messages(SURFACE_DISABLED_REASONS.pullRequests),
      onPreload: preloadThreadPullRequestsPanel,
      onClick: props.onAddPullRequests,
    },
    {
      label: msg("Device"),
      icon: Smartphone,
      shortcut: "M",
      available: props.deviceAvailable,
      disabledReason: messages(SURFACE_DISABLED_REASONS.device),
      onClick: props.onAddDevice,
    },
    ...(props.onAddSubagents
      ? [
          {
            label: msg("Subagents"),
            icon: Bot,
            shortcut: "A",
            available: props.subagentsAvailable === true,
            disabledReason: messages(SURFACE_DISABLED_REASONS.subagents),
            onClick: props.onAddSubagents,
          },
        ]
      : []),
    ...(props.onAddSideChat
      ? [
          {
            label: msg("Side chat"),
            icon: MessagesSquare,
            shortcut: "S",
            available: props.sideChatAvailable === true && !props.sideChatDisabledReason,
            disabledReason:
              props.sideChatDisabledReason ?? messages(SURFACE_DISABLED_REASONS.sideChat),
            onClick: props.onAddSideChat,
          },
        ]
      : []),
  ] as const;
  const canAddSurface = addSurfaceActions.some((action) => action.available);

  if ((props.open === false || !canAddSurface) && addSurfaceMenuPaneId !== null) {
    setAddSurfaceMenuPaneId(null);
  }

  const addSurfaceShortcutLabel = shortcutLabelForCommand(props.keybindings, "rightPanel.new", {
    context: { rightPanelOpen: true, terminalFocus: false },
  });

  const view = useOwnerWindow();
  const addSurfaceMenuOpen = addSurfaceMenuPaneId !== null;
  const addSurfaceMenuBlocked = () =>
    !addSurfaceMenuOpen && view.document.querySelector(LAUNCHER_SHORTCUT_BLOCKING_LAYERS) !== null;
  const onNewSurfaceKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (event.defaultPrevented || event.isComposing) return;
    if (
      resolveShortcutCommand(event, props.keybindings, {
        matchCommand: (candidate) => candidate === "rightPanel.new",
        readContext: () => ({ ...props.getShortcutContext(), rightPanelOpen: true }),
      }) !== "rightPanel.new"
    )
      return;
    if (addSurfaceMenuBlocked()) return;
    event.preventDefault();
    event.stopPropagation();
    if (!event.repeat && !addSurfaceMenuOpen) {
      getAddTriggerRef(resolvedLayout.focusedPaneId).current?.focus();
      setAddSurfaceMenuPaneId(resolvedLayout.focusedPaneId);
    }
  });
  const onMenuAction = useEffectEvent((action: string) => {
    if (action === "rightPanel.new" && !addSurfaceMenuBlocked()) {
      setAddSurfaceMenuPaneId(resolvedLayout.focusedPaneId);
    }
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes document keydown and desktop menu action for the new surface shortcut while the panel is open
  useEffect(() => {
    if (props.open === false || !canAddSurface) return;
    view.document.addEventListener("keydown", onNewSurfaceKeyDown, true);
    const unsubscribe =
      view === window ? window.desktopBridge?.onMenuAction(onMenuAction) : undefined;
    return () => {
      view.document.removeEventListener("keydown", onNewSurfaceKeyDown, true);
      unsubscribe?.();
    };
  }, [props.open, canAddSurface, view]);

  // Updates drop target synchronously from DndContext drag coordinates (no useEffect lag).
  const applyLiveDropTarget = (drag: ActiveTabDrag, clientX: number, clientY: number) => {
    const next = resolveTabDropTarget({
      container: panelBodyRef.current,
      clientX,
      clientY,
      activeDrag: drag,
      panes: resolvedLayout.panes,
      canSplit: props.mode === "inline" && props.onSplitSurfacesToEdge !== undefined,
      canMoveToPane: props.onMoveSurfacesToPane !== undefined,
    });
    dropTargetRef.current = next;
    setDropTarget((current) => {
      if (current === next) return current;
      if (current && current.kind === next.kind) {
        if (current.kind === "invalid") return current;
        if (
          next.kind !== "invalid" &&
          current.paneId === next.paneId &&
          ((current.kind === "edge" && next.kind === "edge" && current.edge === next.edge) ||
            (current.kind === "tab" &&
              next.kind === "tab" &&
              current.surfaceId === next.surfaceId &&
              current.placement === next.placement) ||
            current.kind === "center" ||
            current.kind === "tabbar" ||
            current.kind === "self")
        ) {
          return current;
        }
      }
      return next;
    });
  };

  const finishDragState = () => {
    pointerShieldReleaseRef.current?.();
    pointerShieldReleaseRef.current = null;
    activeDragRef.current = null;
    dropTargetRef.current = null;
    latestPointerRef.current = null;
    setActiveDrag(null);
    setDropTarget(null);
  };

  const handleDragStart = ({ active, activatorEvent }: DragStartEvent) => {
    if (!mountedRef.current) return;
    const activeId = String(active.id);
    const surface = surfacesById.get(activeId);
    if (!surface) return;
    const sourcePane =
      findPaneContainingSurface(resolvedLayout.root, activeId) ?? resolvedLayout.panes[0];
    const sourcePaneId = sourcePane?.id ?? DEFAULT_RIGHT_PANEL_PANE_ID;
    const inSelection =
      hasSelection && selectionPaneId === sourcePaneId && selectedIds.includes(activeId);
    if (!inSelection) clearSelection();
    const movingIds = inSelection ? [...selectedIds] : [activeId];
    const pointer =
      latestPointerRef.current ??
      (activatorEvent instanceof PointerEvent
        ? { x: activatorEvent.clientX, y: activatorEvent.clientY }
        : null);
    const nextDrag: ActiveTabDrag = {
      sourcePaneId,
      surface,
      movingIds,
    };
    activeDragRef.current = nextDrag;
    dropTargetRef.current = null;
    setActiveDrag(nextDrag);
    if (pointer !== null) {
      applyLiveDropTarget(nextDrag, pointer.x, pointer.y);
    } else {
      setDropTarget(null);
    }
    pointerShieldReleaseRef.current?.();
    pointerShieldReleaseRef.current = acquireBrowserPointerShield();
  };

  const handleDragMove = (_event: DragMoveEvent) => {
    const drag = activeDragRef.current;
    const pointer = latestPointerRef.current;
    if (!drag || !pointer) return;
    applyLiveDropTarget(drag, pointer.x, pointer.y);
  };

  const handleDragEnd = ({ over }: DragEndEvent) => {
    const drag = activeDragRef.current;
    const releasePointer = latestPointerRef.current;
    const target =
      drag && releasePointer
        ? resolveTabDropTarget({
            container: panelBodyRef.current,
            clientX: releasePointer.x,
            clientY: releasePointer.y,
            activeDrag: drag,
            panes: resolvedLayout.panes,
            canSplit: props.mode === "inline" && props.onSplitSurfacesToEdge !== undefined,
            canMoveToPane: props.onMoveSurfacesToPane !== undefined,
          })
        : dropTargetRef.current;
    finishDragState();
    if (!mountedRef.current || !drag) return;

    const { sourcePaneId, movingIds } = drag;
    if (target) {
      if (target.kind === "self" || target.kind === "invalid") {
        return;
      }
      if (target.kind === "edge") {
        props.onSplitSurfacesToEdge?.(movingIds, target.paneId, target.edge);
        return;
      }
      if (target.kind === "center" || target.kind === "tabbar") {
        const destinationPaneId = props.mode === "sheet" ? sourcePaneId : target.paneId;
        if (destinationPaneId !== sourcePaneId || target.kind === "tabbar") {
          if (props.onMoveSurfacesToPane) {
            props.onMoveSurfacesToPane(movingIds, destinationPaneId);
          } else if (destinationPaneId === sourcePaneId && props.surfaces.length > 0) {
            const lastId = props.surfaces.at(-1)?.id;
            if (lastId && !movingIds.includes(lastId)) {
              props.onMoveSurfaces?.(movingIds, lastId);
            }
          }
        }
        return;
      }
      if (target.kind === "tab") {
        const destinationPaneId =
          props.mode === "sheet"
            ? (findPaneContainingSurface(resolvedLayout.root, target.surfaceId)?.id ?? sourcePaneId)
            : target.paneId;
        if (destinationPaneId === sourcePaneId && !props.onMoveSurfacesToPane) {
          if (!movingIds.includes(target.surfaceId)) {
            props.onMoveSurfaces?.(movingIds, target.surfaceId);
          }
          return;
        }
        props.onMoveSurfacesToPane?.(
          movingIds,
          destinationPaneId,
          target.surfaceId,
          target.placement,
        );
        return;
      }
    }

    if (!over) return;
    const targetId = String(over.id);
    if (movingIds.includes(targetId)) return;
    if (props.onMoveSurfacesToPane) {
      const targetPane = findPaneContainingSurface(resolvedLayout.root, targetId);
      if (targetPane) {
        props.onMoveSurfacesToPane(movingIds, targetPane.id, targetId);
        return;
      }
    }
    props.onMoveSurfaces?.(movingIds, targetId);
  };

  const handleAddSurfaceMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const action = surfaceShortcutActionForKey(addSurfaceActions, event.nativeEvent);
    if (!action) return;
    event.preventDefault();
    event.stopPropagation();
    setAddSurfaceMenuPaneId(null);
    action.onClick();
  };

  const handleTabContextMenu = async (
    event: ReactMouseEvent,
    surface: RightPanelSurface,
    paneSurfaces: readonly RightPanelSurface[],
  ) => {
    event.preventDefault();
    event.stopPropagation();

    const api = readLocalApi();
    if (!api) return;

    // Always scope bulk closes to the tab's real pane (even in narrow `mode === "sheet"`),
    // so "Close others" / "Close to the right" / "Close pane" never closes sibling panes' sessions.
    const realPane = resolvedLayout.isSplit
      ? findPaneContainingSurface(resolvedLayout.root, surface.id)
      : null;
    const scopedPaneSurfaces = realPane
      ? realPane.surfaceIds.flatMap((id) => {
          const entry = surfacesById.get(id);
          return entry ? [entry] : [];
        })
      : paneSurfaces;
    const surfaceIndex = scopedPaneSurfaces.findIndex((entry) => entry.id === surface.id);
    if (surfaceIndex < 0) return;

    const paneEl =
      event.currentTarget instanceof Element
        ? event.currentTarget.closest<HTMLElement>("[data-right-panel-pane]")
        : null;
    const paneRect = paneEl?.getBoundingClientRect() ?? null;
    const canContextSplitRight =
      paneRect === null || paneRect.width === 0 || paneRect.width >= RIGHT_PANEL_MIN_PANE_PX * 2;
    const canContextSplitDown =
      paneRect === null || paneRect.height === 0 || paneRect.height >= RIGHT_PANEL_MIN_PANE_PX * 2;

    const items: ContextMenuItem<TabContextMenuAction>[] = [];
    if ((surface.kind === "thread" || surface.kind === "linked-thread") && props.onOpenInMainView) {
      items.push({ id: "open-in-main-view", label: gt`Open in main view` });
    }
    if (props.mode === "inline" && props.onSplitSurface) {
      items.push(
        { id: "split-right", label: gt`Split right`, disabled: !canContextSplitRight },
        { id: "split-down", label: gt`Split down`, disabled: !canContextSplitDown },
      );
    }
    if (isPreviewFileSurface(surface) && props.onKeepFile) {
      items.push({ id: "keep-open", label: gt`Keep open` });
    }
    if (surface.kind === "device" && props.onRenameDevice)
      items.push({ id: "rename", label: gt`Rename` });
    if (surface.kind === "file" && surface.attachment === undefined) {
      items.push({ id: "copy-path", label: gt`Copy path` });
    }
    const menuPreviewTabId = previewTabIdOf(surface, props.previewSessions);
    const menuOverlay = menuPreviewTabId ? (props.desktopByTabId[menuPreviewTabId] ?? null) : null;
    const menuMuted = menuOverlay?.audioMuted ?? false;
    if (surface.kind === "preview") {
      items.push({
        id: "duplicate",
        label: gt`Duplicate`,
        disabled: !props.browserAvailable || !menuPreviewTabId || !props.onDuplicateBrowser,
      });
      items.push({
        id: "toggle-mute",
        ...tabMuteMenuItem(
          {
            overlay: menuOverlay,
            canResolveRuntimeTabId: props.previewRuntimeTabId !== undefined,
          },
          messages,
        ),
      });
    }
    items.push(
      selectedIds.includes(surface.id)
        ? { id: "close-selected", label: gt`Close selected tabs` }
        : { id: "close", label: gt`Close` },
      {
        id: "close-others",
        label: gt`Close others`,
        disabled: scopedPaneSurfaces.length <= 1,
      },
      {
        id: "close-to-right",
        label: gt`Close to the right`,
        disabled: surfaceIndex >= scopedPaneSurfaces.length - 1,
      },
      ...(resolvedLayout.isSplit
        ? [
            {
              id: "close-pane" as const,
              label: gt`Close pane`,
              disabled: scopedPaneSurfaces.length === 0,
            },
          ]
        : []),
      {
        id: "close-all",
        label: gt`Close all`,
        disabled: props.surfaces.length === 0,
      },
    );

    const action = await api.contextMenu.show(
      items,
      { x: event.clientX, y: event.clientY },
      contextMenuSourceOf(event),
    );
    switch (action) {
      case "open-in-main-view":
        if (surface.kind === "thread" || surface.kind === "linked-thread") {
          props.onOpenInMainView?.(surface);
        }
        break;
      case "split-right":
        if (canContextSplitRight) props.onSplitSurface?.(surface, "right");
        break;
      case "split-down":
        if (canContextSplitDown) props.onSplitSurface?.(surface, "bottom");
        break;
      case "keep-open":
        if (isPreviewFileSurface(surface)) {
          props.onKeepFile?.(surface.relativePath);
        }
        break;
      case "rename":
        setRenamingDevice(surface.id);
        break;
      case "copy-path":
        if (surface.kind === "file" && surface.attachment === undefined) {
          props.onCopyFilePath(surface.relativePath);
        }
        break;
      case "duplicate":
        props.onDuplicateBrowser?.(surface);
        break;
      case "toggle-mute": {
        const runtimeTabId =
          menuPreviewTabId && menuOverlay
            ? (props.previewRuntimeTabId?.(menuPreviewTabId) ?? null)
            : null;
        if (runtimeTabId) {
          void previewBridge?.setAudioMuted(runtimeTabId, !menuMuted).catch(() => undefined);
        }
        break;
      }
      case "close":
        props.onCloseSurface(surface);
        break;
      case "close-selected":
        props.onCloseSelectedSurfaces(selectedSurfaces);
        break;
      case "close-others":
        if (resolvedLayout.isSplit) {
          const toClose = scopedPaneSurfaces.filter((entry) => entry.id !== surface.id);
          if (toClose.length > 0) props.onCloseSelectedSurfaces(toClose);
        } else {
          props.onCloseOtherSurfaces(surface);
        }
        break;
      case "close-to-right":
        if (resolvedLayout.isSplit) {
          const toClose = scopedPaneSurfaces.slice(surfaceIndex + 1);
          if (toClose.length > 0) props.onCloseSelectedSurfaces(toClose);
        } else {
          props.onCloseSurfacesToRight(surface);
        }
        break;
      case "close-pane":
        if (scopedPaneSurfaces.length > 0) props.onCloseSelectedSurfaces(scopedPaneSurfaces);
        break;
      case "close-all":
        props.onCloseAllSurfaces();
        break;
      case null:
        break;
    }
  };

  const handleTabAuxClick = (event: ReactMouseEvent, surface: RightPanelSurface) => {
    if (event.button !== 1) return;
    event.preventDefault();
    event.stopPropagation();
    props.onCloseSurface(surface);
  };
  const onActivateTab = useStableCallback(
    (surface: RightPanelSurface, extendSelection: boolean) => {
      const targetPane = findPaneContainingSurface(resolvedLayout.root, surface.id);
      if (extendSelection && targetPane && targetPane.activeSurfaceId) {
        setSelection(
          surface.id === targetPane.activeSurfaceId
            ? null
            : {
                scope: props.selectionScope,
                paneId: targetPane.id,
                anchorId: targetPane.activeSurfaceId,
                endId: surface.id,
              },
        );
        return;
      }
      setSelection(null);
      props.onActivate(surface);
    },
  );
  const onCloseTab = useStableCallback(props.onCloseSurface);
  const onKeepFileTab = useStableCallback((relativePath: string) => {
    props.onKeepFile?.(relativePath);
  });
  const onTabAuxClick = useStableCallback(handleTabAuxClick);
  const onTabContextMenu = useStableCallback(
    (
      event: ReactMouseEvent,
      surface: RightPanelSurface,
      paneSurfaces: readonly RightPanelSurface[],
    ) => {
      void handleTabContextMenu(event, surface, paneSurfaces);
    },
  );
  const onStartRenameTab = useStableCallback((surfaceId: string) => setRenamingDevice(surfaceId));
  const onFinishRenameTab = useStableCallback((surfaceId: string, title: string) => {
    props.onRenameDevice?.(surfaceId, title);
    setRenamingDevice(null);
  });

  const renderPane = (pane: RightPanelPaneNode, placement: RightPanelPanePlacement) => {
    const paneSurfaces = pane.surfaceIds.flatMap((id) => {
      const entry = surfacesById.get(id);
      return entry ? [entry] : [];
    });
    const paneActiveSurface = pane.activeSurfaceId
      ? (surfacesById.get(pane.activeSurfaceId) ?? null)
      : null;
    const isFocusedPane = pane.id === resolvedLayout.focusedPaneId;
    const paneContent = props.renderSurfaceContent
      ? props.renderSurfaceContent({
          paneId: pane.id,
          surface: paneActiveSurface,
          surfaces: paneSurfaces,
          activeSurfaceId: pane.activeSurfaceId,
          isFocusedPane,
        })
      : props.children;
    return (
      <RightPanelPane
        key={pane.id}
        rootProps={props}
        pane={pane}
        paneSurfaces={paneSurfaces}
        placement={placement}
        isSplit={resolvedLayout.isSplit && props.mode !== "sheet"}
        isFocusedPane={isFocusedPane}
        ownsDesktopTitleBar={ownsDesktopTitleBar}
        resolvedTheme={resolvedTheme}
        browserProfiles={browserProfiles}
        addSurfaceActions={addSurfaceActions}
        canAddSurface={canAddSurface}
        addSurfaceMenuOpen={addSurfaceMenuPaneId === pane.id}
        onAddSurfaceMenuOpenChange={(open) => setAddSurfaceMenuPaneId(open ? pane.id : null)}
        addSurfaceTriggerRef={getAddTriggerRef(pane.id)}
        addSurfaceShortcutLabel={addSurfaceShortcutLabel}
        onAddSurfaceMenuKeyDown={handleAddSurfaceMenuKeyDown}
        selectedIds={selectionPaneId === pane.id ? selectedIds : []}
        hasSelection={hasSelection && selectionPaneId === pane.id}
        onClearSelection={clearSelection}
        activeDrag={activeDrag}
        dropTarget={dropTarget}
        renamingDevice={renamingDevice}
        onActivateTab={onActivateTab}
        onKeepFileTab={onKeepFileTab}
        onCloseTab={onCloseTab}
        onTabAuxClick={onTabAuxClick}
        onTabContextMenu={onTabContextMenu}
        onStartRenameTab={onStartRenameTab}
        onFinishRenameTab={onFinishRenameTab}
        content={paneContent}
      />
    );
  };

  return (
    <PreviewPanelShell
      workspaceArea
      workspaceFocusKey={`panel:${props.environmentId}:${resolvedLayout.focusedPaneId}:${focusedSurface?.id ?? "empty"}`}
      workspaceLabel={
        focusedSurface
          ? gt`Workspace panel: ${{
              title: surfaceTitle(
                focusedSurface,
                props.previewSessions,
                props.terminalLabelsById,
                messages,
              ),
            }}`
          : gt`Workspace panel`
      }
      mode={props.mode}
      {...(props.maximized !== undefined ? { maximized: props.maximized } : {})}
      {...(props.open !== undefined ? { open: props.open } : {})}
      {...(props.restoreFocusOnUnmount
        ? { restoreFocusOnUnmount: props.restoreFocusOnUnmount }
        : {})}
      {...(props.widthStorageKey !== undefined ? { widthStorageKey: props.widthStorageKey } : {})}
      {...(props.defaultWidth !== undefined ? { defaultWidth: props.defaultWidth } : {})}
      {...(props.inlineSize ? { inlineSize: props.inlineSize } : {})}
      onMouseDown={preventThumbButtonFocus}
      onMouseUp={(event) =>
        takeThumbButtonNavigation(
          event,
          focusedSurface?.kind === "preview"
            ? (action) => dispatchPreviewAction(action, view)
            : undefined,
        )
      }
    >
      <DndContext
        key={props.selectionScope}
        sensors={sensors}
        collisionDetection={closestCenter}
        onDragStart={handleDragStart}
        onDragMove={handleDragMove}
        onDragEnd={handleDragEnd}
        onDragCancel={finishDragState}
      >
        <div ref={panelBodyRef} className="flex min-h-0 flex-1 flex-col">
          {resolvedLayout.isSplit && props.mode !== "sheet" ? (
            <RightPanelSplitView
              node={resolvedLayout.root}
              placement={SINGLE_PANE_PLACEMENT}
              onResizeSplit={(splitId, sizes) => props.onResizeSplit?.(splitId, sizes)}
              renderPane={renderPane}
            />
          ) : (
            renderPane(
              props.mode === "sheet" && resolvedLayout.isSplit
                ? {
                    type: "pane",
                    id: focusedPane.id,
                    surfaceIds: resolvedLayout.panes.flatMap((pane) => pane.surfaceIds),
                    activeSurfaceId: focusedPane.activeSurfaceId,
                  }
                : resolvedLayout.panes[0]!,
              SINGLE_PANE_PLACEMENT,
            )
          )}
        </div>
        <DragOverlay dropAnimation={null}>
          {activeDrag ? (
            <div className="pointer-events-none flex h-7 max-w-44 items-center gap-1.5 rounded-md border border-border bg-popover px-2 text-xs text-foreground shadow-md">
              <span className="truncate">
                {surfaceTitle(
                  activeDrag.surface,
                  props.previewSessions,
                  props.terminalLabelsById,
                  messages,
                )}
              </span>
              {activeDrag.movingIds.length > 1 ? (
                <span className="shrink-0 rounded bg-primary/15 px-1 text-[10px] font-medium text-primary">
                  +{activeDrag.movingIds.length - 1}
                </span>
              ) : null}
            </div>
          ) : null}
        </DragOverlay>
      </DndContext>
    </PreviewPanelShell>
  );
}

function DeviceTabTooltip(props: {
  surface: Extract<RightPanelSurface, { kind: "device" }>;
  environmentId: EnvironmentId | null;
  title: string;
}) {
  const gt = useGT();
  const target = props.surface.target;
  const { state } = useDeviceState(target ? props.environmentId : null);
  const device = target
    ? state.devices.find((entry) => entry.hostId === target.hostId && entry.id === target.deviceId)
    : undefined;
  const host = target ? state.hosts.find((entry) => entry.id === target.hostId) : undefined;
  return (
    <div className="flex flex-col gap-0.5">
      <span dir={textDirection(props.title)}>{props.title}</span>
      {target ? (
        <span className="text-muted-foreground">
          {host?.label ?? gt`Device host`} ·{" "}
          {device?.version ?? (target.platform === "ios" ? "iOS" : "Android")}
        </span>
      ) : null}
    </div>
  );
}
