import "~/index.css";

import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import { useRef, useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { InputGroup, InputGroupAddon, InputGroupInput } from "~/components/ui/input-group";
import { useBrowserSurfaceStore } from "~/browser/browserSurfaceStore";
import {
  DEFAULT_RIGHT_PANEL_PANE_ID,
  splitPaneInLayout,
  type RightPanelLayoutNode,
} from "~/rightPanelSplitLayout";
import type { RightPanelSurface } from "~/rightPanelStore";
import { act, render } from "../../test/render";
import {
  RightPanelTabs,
  type RightPanelTabsHandle,
  type RightPanelTabsProps,
} from "./RightPanelTabs";
import { subscribePreviewAction } from "./preview/previewActionBus";

const navigateHistory = vi.hoisted(() => vi.fn());
const showContextMenu = vi.hoisted(() => vi.fn());
vi.mock(import("~/env"), async (original) => ({ ...(await original()), isElectron: true }));
vi.mock("../navigationHistory", () => ({ canNavigateHistory: () => true, navigateHistory }));
vi.mock(import("../localApi"), async (original) => ({
  ...(await original()),
  readLocalApi: () => ({ contextMenu: { show: showContextMenu } }) as never,
}));

const SIDE_CHAT_TITLE = "مراجعة صفحة الإعدادات قبل إطلاق النسخة الجديدة (v2)";
vi.mock(import("../state/threads"), async (original) => {
  const { Atom: EffectAtom } = await import("effect/reactivity");
  const sideChatShellAtom = EffectAtom.make(() => ({
    title: SIDE_CHAT_TITLE,
    lineage: { sideChat: true },
    runtime: null,
  }));
  const emptyShellAtom = EffectAtom.make(null);
  return {
    ...(await original()),
    environmentThreadShells: {
      quietThreadShellAtom: (ref: { readonly threadId: string }) =>
        ref.threadId === "side-chat-1" ? sideChatShellAtom : emptyShellAtom,
    } as never,
  };
});

const BROWSER_SURFACE: RightPanelSurface = {
  id: "browser:tab-1",
  kind: "preview",
  resourceId: "tab-1",
};
const DIFF_SURFACE: RightPanelSurface = { id: "diff", kind: "diff" };

function panel(
  activeSurface: RightPanelSurface,
  surfaces: RightPanelSurface[] = [BROWSER_SURFACE, DIFF_SURFACE],
  overrides: Partial<RightPanelTabsProps> = {},
) {
  const noop = () => {};
  const props: RightPanelTabsProps = {
    mode: "inline",
    keybindings: [],
    getShortcutContext: () => ({
      terminalFocus: false,
      terminalOpen: false,
      previewFocus: false,
      previewOpen: true,
      isWeb: true,
      isDesktop: false,
    }),
    surfaces,
    environmentId: EnvironmentId.make("environment-local"),
    activeSurfaceId: activeSurface.id,
    pendingSurfaceIds: new Set(),
    previewSessions: {},
    desktopByTabId: {},
    terminalLabelsById: new Map(),
    onActivate: noop,
    onCloseSurface: noop,
    onCloseSelectedSurfaces: noop,
    onCloseOtherSurfaces: noop,
    onCloseSurfacesToRight: noop,
    onCloseAllSurfaces: noop,
    onCopyFilePath: noop,
    onAddBrowser: noop,
    onAddBrowserInProfile: noop,
    onAddTerminal: noop,
    onAddDiff: noop,
    onAddFiles: noop,
    onAddPullRequest: noop,
    onAddPullRequests: noop,
    onAddDevice: noop,
    browserAvailable: true,
    terminalAvailable: true,
    diffAvailable: true,
    filesAvailable: true,
    pullRequestAvailable: true,
    pullRequestsAvailable: true,
    deviceAvailable: true,
    children: (
      <div data-testid="surface-content">
        {/* Stands in for ServerBrowserSurface, whose page canvas handles thumb buttons itself. */}
        <canvas data-testid="page-canvas" onMouseUp={(event) => event.preventDefault()} />
        <InputGroup>
          <InputGroupInput aria-label="Address" />
          <InputGroupAddon data-testid="address-addon" align="inline-end" />
        </InputGroup>
      </div>
    ),
  };
  return <RightPanelTabs {...props} {...overrides} />;
}

// Chromium focuses on an uncancelled mousedown and runs history back/forward on an
// uncancelled button 3/4 mouseup.
function releaseThumbButton(
  target: Element,
  button: 3 | 4,
): { focusMoved: boolean; routerMoved: boolean } {
  const focused = document.activeElement;
  const down = new MouseEvent("mousedown", { bubbles: true, cancelable: true, button });
  const up = new MouseEvent("mouseup", { bubbles: true, cancelable: true, button });
  target.dispatchEvent(down);
  target.dispatchEvent(up);
  return {
    focusMoved: !down.defaultPrevented || document.activeElement !== focused,
    routerMoved: !up.defaultPrevented,
  };
}

const STAYS_PUT = { focusMoved: false, routerMoved: false };

describe("right panel thumb buttons", () => {
  it("go back and forward in the active browser tab instead of the app router", async () => {
    const actions: string[] = [];
    using _subscription = { [Symbol.dispose]: subscribePreviewAction((a) => actions.push(a)) };
    await using screen = await render(panel(BROWSER_SURFACE));
    const tabStrip = screen.container.querySelector("[data-right-panel-tabbar]")!;
    const content = screen.getByTestId("surface-content").element();

    expect(releaseThumbButton(tabStrip, 3)).toEqual(STAYS_PUT);
    expect(releaseThumbButton(content, 4)).toEqual(STAYS_PUT);
    // The address addon focuses its input on press; a thumb press must leave focus alone.
    expect(releaseThumbButton(screen.getByTestId("address-addon").element(), 3)).toEqual(STAYS_PUT);
    expect(actions).toEqual(["back", "forward", "back"]);

    // The page canvas already went back in the tab; the panel must not go back a second time.
    releaseThumbButton(screen.getByTestId("page-canvas").element(), 3);
    expect(actions).toEqual(["back", "forward", "back"]);
  });
});

async function pressModT() {
  const event = new KeyboardEvent("keydown", {
    key: "t",
    ctrlKey: true,
    bubbles: true,
    cancelable: true,
  });
  await act(() => {
    document.body.dispatchEvent(event);
  });
  return event.defaultPrevented;
}

describe("add surface launcher", () => {
  it("keeps menu focus and surface shortcuts working when Mod+T is pressed again while the Add menu is open", async () => {
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    const onAddFiles = vi.fn();
    await using _screen = await render(
      <RightPanelTabs
        {...(panel(DIFF_SURFACE).props as RightPanelTabsProps)}
        open
        surfaces={[]}
        activeSurfaceId={null}
        keybindings={DEFAULT_RESOLVED_KEYBINDINGS}
        onAddFiles={onAddFiles}
      >
        {null}
      </RightPanelTabs>,
    );

    expect(await pressModT()).toBe(true);
    const menu = page.getByRole("menu");
    await expect.element(menu).toBeVisible();
    await vi.waitFor(() => {
      expect(menu.element().contains(document.activeElement)).toBe(true);
    });

    expect(await pressModT()).toBe(true);
    await expect.element(menu).toBeVisible();
    await vi.waitFor(() => {
      expect(menu.element().contains(document.activeElement)).toBe(true);
    });

    await userEvent.keyboard("f");
    await vi.waitFor(() => {
      expect(onAddFiles).toHaveBeenCalledTimes(1);
    });
    await expect.element(menu).not.toBeInTheDocument();
  });
});

describe("preview file tab context menu", () => {
  it("offers Keep open on preview file tabs and omits it on kept file tabs", async () => {
    showContextMenu.mockReset();
    const previewFile: RightPanelSurface = {
      id: "file:src/preview.ts",
      kind: "file",
      relativePath: "src/preview.ts",
      revealLine: null,
      revealRequestId: 1,
      tabMode: "preview",
    };
    const keptFile: RightPanelSurface = {
      id: "file:src/kept.ts",
      kind: "file",
      relativePath: "src/kept.ts",
      revealLine: null,
      revealRequestId: 2,
    };
    const onKeepFile = vi.fn();
    await using screen = await render(
      <RightPanelTabs
        {...(panel(previewFile).props as RightPanelTabsProps)}
        surfaces={[previewFile, keptFile]}
        activeSurfaceId={previewFile.id}
        onKeepFile={onKeepFile}
      >
        {null}
      </RightPanelTabs>,
    );

    showContextMenu.mockResolvedValueOnce("keep-open");
    await act(async () => {
      screen
        .getByRole("button", { name: "preview.ts" })
        .element()
        .dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    });
    await vi.waitFor(() => {
      expect(onKeepFile).toHaveBeenCalledWith("src/preview.ts");
    });
    const previewItems = showContextMenu.mock.calls[0]?.[0] as Array<{ id: string; label: string }>;
    expect(previewItems).toContainEqual({ id: "keep-open", label: "Keep open" });

    showContextMenu.mockResolvedValueOnce(null);
    await act(async () => {
      screen
        .getByRole("button", { name: "kept.ts" })
        .element()
        .dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    });
    await vi.waitFor(() => {
      expect(showContextMenu).toHaveBeenCalledTimes(2);
    });
    const keptItems = showContextMenu.mock.calls[1]?.[0] as Array<{ id: string; label: string }>;
    expect(keptItems.some((item) => item.id === "keep-open")).toBe(false);
  });
});

describe("side chat tab", () => {
  it("lays a right-to-left title out right to left in its tooltip", async () => {
    const sideChat: RightPanelSurface = {
      id: "thread:side-chat-1",
      kind: "thread",
      threadId: ThreadId.make("side-chat-1"),
    };
    await using screen = await render(panel(sideChat, [sideChat, DIFF_SURFACE]));
    await screen.getByText(SIDE_CHAT_TITLE, { exact: true }).hover();
    await vi.waitFor(() => {
      expect(page.getByText(SIDE_CHAT_TITLE, { exact: true }).all()).toHaveLength(2);
    });
    const tooltipTitle = page.getByText(SIDE_CHAT_TITLE, { exact: true }).last();
    await expect.element(tooltipTitle).toBeVisible();
    expect(tooltipTitle.element().closest("button")).toBeNull();
    expect(tooltipTitle.element().getAttribute("dir")).toBe("rtl");
  });
});

// regression: #19079
it("closes the tab even when the pointer moves past the drag threshold", async () => {
  const onCloseSurface = vi.fn();
  const onMoveSurfaces = vi.fn();
  await using screen = await render(
    panel(BROWSER_SURFACE, undefined, { onCloseSurface, onMoveSurfaces }),
  );
  const close = screen.getByRole("button", { name: "Close Diff" }).element();
  const pointer = (type: string, clientX: number) =>
    close.dispatchEvent(
      new PointerEvent(type, {
        bubbles: true,
        cancelable: true,
        isPrimary: true,
        pointerType: "mouse",
        buttons: type === "pointerup" ? 0 : 1,
        clientX,
      }),
    );
  await act(() => {
    pointer("pointerdown", 100);
    pointer("pointermove", 20);
    pointer("pointerup", 20);
    close.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  });
  expect(onMoveSurfaces).not.toHaveBeenCalled();
  expect(onCloseSurface).toHaveBeenCalledExactlyOnceWith(DIFF_SURFACE);
});

function fileSurface(relativePath: string, tabMode?: "preview"): RightPanelSurface {
  return {
    id: `file:${relativePath}`,
    kind: "file",
    relativePath,
    revealLine: null,
    revealRequestId: 1,
    ...(tabMode ? { tabMode } : {}),
  };
}

function dispatchPointer(
  target: EventTarget,
  type: "pointerdown" | "pointermove" | "pointerup" | "pointercancel",
  options: {
    clientX: number;
    clientY: number;
    button?: number;
    pointerId?: number;
    pointerType?: string;
    shiftKey?: boolean;
  },
) {
  target.dispatchEvent(
    new PointerEvent(type, {
      bubbles: true,
      cancelable: true,
      isPrimary: true,
      pointerId: options.pointerId ?? 1,
      pointerType: options.pointerType ?? "mouse",
      button: options.button ?? 0,
      buttons: type === "pointerup" || type === "pointercancel" ? 0 : 1,
      clientX: options.clientX,
      clientY: options.clientY,
      shiftKey: options.shiftKey ?? false,
    }),
  );
}

function ControlledRightPanelTabs(props: {
  initialActive: RightPanelSurface;
  surfaces: RightPanelSurface[];
  overrides?: Partial<RightPanelTabsProps>;
}) {
  const [activeId, setActiveId] = useState(props.initialActive.id);
  const { onActivate, ...restOverrides } = props.overrides ?? {};
  const activeSurface =
    props.surfaces.find((surface) => surface.id === activeId) ?? props.initialActive;
  return panel(activeSurface, props.surfaces, {
    ...restOverrides,
    onActivate: (surface) => {
      setActiveId(surface.id);
      onActivate?.(surface);
    },
  });
}

describe("tab switching, drag activation, and hit targets", () => {
  it("switches immediately on downward pointer drift without activating drag or swallowing clicks", async () => {
    const fileA = fileSurface("src/alpha.ts");
    const fileB = fileSurface("src/beta.ts");
    const onActivate = vi.fn();
    const onMoveSurfaces = vi.fn();
    await using screen = await render(
      <ControlledRightPanelTabs
        initialActive={fileA}
        surfaces={[fileA, fileB]}
        overrides={{ onActivate, onMoveSurfaces }}
      />,
    );

    const betaButton = screen.getByRole("button", { name: "beta.ts" }).element();
    const rect = betaButton.getBoundingClientRect();
    const startX = rect.left + rect.width / 2;
    const startY = rect.top + rect.height / 2;

    // Press on inactive tab and drift downward > 8px (past old 6px threshold) toward file body.
    await act(() => {
      dispatchPointer(betaButton, "pointerdown", { clientX: startX, clientY: startY });
    });
    expect(onActivate).toHaveBeenCalledExactlyOnceWith(fileB);
    expect(betaButton.closest("[data-active-tab]")?.getAttribute("data-active-tab")).toBe("true");

    await act(() => {
      dispatchPointer(document, "pointermove", { clientX: startX + 2, clientY: startY + 14 });
      dispatchPointer(document, "pointerup", { clientX: startX + 2, clientY: startY + 14 });
      betaButton.dispatchEvent(
        new MouseEvent("click", {
          bubbles: true,
          cancelable: true,
          clientX: startX + 2,
          clientY: startY + 14,
          detail: 1,
        }),
      );
    });

    // Deduped click does not call onActivate a second time; vertical drift cancels drag cleanly.
    expect(onActivate).toHaveBeenCalledTimes(1);
    expect(onMoveSurfaces).not.toHaveBeenCalled();

    // No 50ms capture-phase click swallower was installed, so an immediate follow-up click works.
    const alphaButton = screen.getByRole("button", { name: "alpha.ts" }).element();
    const alphaRect = alphaButton.getBoundingClientRect();
    await act(() => {
      dispatchPointer(alphaButton, "pointerdown", {
        clientX: alphaRect.left + alphaRect.width / 2,
        clientY: alphaRect.top + alphaRect.height / 2,
      });
      // Release outside the tab (no click fires on alphaButton).
      dispatchPointer(document, "pointerup", {
        clientX: alphaRect.left + alphaRect.width / 2,
        clientY: alphaRect.top + 120,
      });
    });
    expect(onActivate).toHaveBeenCalledTimes(2);
    expect(onActivate).toHaveBeenLastCalledWith(fileA);

    // Wait past the micro/macrotask reset and verify keyboard activation is never blocked by stale ref.
    await new Promise((resolve) => setTimeout(resolve, 20));
    await act(() => {
      alphaButton.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      alphaButton.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    });
    expect(onActivate).toHaveBeenCalledTimes(3);
  });

  it("activates once and does not drag on small horizontal jitter within the 8px threshold", async () => {
    const fileA = fileSurface("src/alpha.ts");
    const fileB = fileSurface("src/beta.ts");
    const onActivate = vi.fn();
    const onMoveSurfaces = vi.fn();
    await using screen = await render(panel(fileA, [fileA, fileB], { onActivate, onMoveSurfaces }));

    const betaButton = screen.getByRole("button", { name: "beta.ts" }).element();
    const rect = betaButton.getBoundingClientRect();
    const startX = rect.left + rect.width / 2;
    const startY = rect.top + rect.height / 2;

    // 7px horizontal drift (would have activated drag under old distance: 6) and release in place.
    await act(() => {
      dispatchPointer(betaButton, "pointerdown", { clientX: startX, clientY: startY });
      dispatchPointer(document, "pointermove", { clientX: startX + 7, clientY: startY + 2 });
      dispatchPointer(document, "pointerup", { clientX: startX + 7, clientY: startY + 2 });
      betaButton.dispatchEvent(
        new MouseEvent("click", {
          bubbles: true,
          cancelable: true,
          clientX: startX + 7,
          clientY: startY + 2,
          detail: 1,
        }),
      );
    });

    expect(onMoveSurfaces).not.toHaveBeenCalled();
    expect(onActivate).toHaveBeenCalledExactlyOnceWith(fileB);
  });

  it("keeps horizontal drag reorder, Shift multi-select, double-click keep-open, and touch scroll intact", async () => {
    const fileA = fileSurface("src/a.ts");
    const fileB = fileSurface("src/b.ts", "preview");
    const fileC = fileSurface("src/c.ts");
    const onActivate = vi.fn();
    const onKeepFile = vi.fn();
    const onMoveSurfaces = vi.fn();
    await using screen = await render(
      <ControlledRightPanelTabs
        initialActive={fileA}
        surfaces={[fileA, fileB, fileC]}
        overrides={{ onActivate, onKeepFile, onMoveSurfaces, layoutControls: <span /> }}
      />,
    );

    const alphaButton = screen.getByRole("button", { name: "a.ts" }).element();
    const betaButton = screen.getByRole("button", { name: "b.ts" }).element();
    const gammaButton = screen.getByRole("button", { name: "c.ts" }).element();

    // Touch pointerdown does not switch prematurely (protects horizontal touch scroll).
    const betaRect = betaButton.getBoundingClientRect();
    await act(() => {
      dispatchPointer(betaButton, "pointerdown", {
        clientX: betaRect.left + betaRect.width / 2,
        clientY: betaRect.top + betaRect.height / 2,
        pointerType: "touch",
      });
      dispatchPointer(document, "pointercancel", {
        clientX: betaRect.left + betaRect.width / 2,
        clientY: betaRect.top + betaRect.height / 2,
        pointerType: "touch",
      });
    });
    expect(onActivate).not.toHaveBeenCalled();

    // Shift-click extends multi-selection without switching on pointerdown.
    await act(() => {
      dispatchPointer(betaButton, "pointerdown", {
        clientX: betaRect.left + betaRect.width / 2,
        clientY: betaRect.top + betaRect.height / 2,
        shiftKey: true,
      });
      dispatchPointer(document, "pointerup", {
        clientX: betaRect.left + betaRect.width / 2,
        clientY: betaRect.top + betaRect.height / 2,
        shiftKey: true,
      });
      betaButton.dispatchEvent(
        new MouseEvent("click", { bubbles: true, cancelable: true, shiftKey: true, detail: 1 }),
      );
    });
    expect(onActivate).not.toHaveBeenCalled();
    expect(alphaButton.closest("[data-selected-tab]")).not.toBeNull();
    expect(betaButton.closest("[data-selected-tab]")).not.toBeNull();

    // Dragging a selected tab horizontally past 8px drags the whole selected group.
    const gammaRect = gammaButton.getBoundingClientRect();
    const dragTabHorizontally = async (
      source: Element,
      from: { x: number; y: number },
      to: { x: number; y: number },
    ) => {
      await act(async () => {
        dispatchPointer(source, "pointerdown", { clientX: from.x, clientY: from.y });
        dispatchPointer(document, "pointermove", { clientX: from.x + 12, clientY: from.y + 2 });
        await new Promise((resolve) => requestAnimationFrame(resolve));
      });
      await act(async () => {
        dispatchPointer(document, "pointermove", { clientX: to.x, clientY: to.y });
        await new Promise((resolve) => requestAnimationFrame(resolve));
      });
      await act(async () => {
        dispatchPointer(document, "pointerup", { clientX: to.x, clientY: to.y });
        await new Promise((resolve) => requestAnimationFrame(resolve));
      });
    };

    await dragTabHorizontally(
      betaButton,
      { x: betaRect.left + betaRect.width / 2, y: betaRect.top + betaRect.height / 2 },
      { x: gammaRect.left + gammaRect.width / 2, y: gammaRect.top + gammaRect.height / 2 },
    );
    expect(onActivate).not.toHaveBeenCalled();
    expect(onMoveSurfaces).toHaveBeenCalledWith([fileA.id, fileB.id], fileC.id);

    // Wait past @dnd-kit's 50ms post-drag click cleanup before starting a separate click gesture.
    await new Promise((resolve) => setTimeout(resolve, 60));

    // Clicking a selected tab without dragging collapses multi-selection and activates it.
    await act(() => {
      dispatchPointer(betaButton, "pointerdown", {
        clientX: betaRect.left + betaRect.width / 2,
        clientY: betaRect.top + betaRect.height / 2,
      });
      dispatchPointer(document, "pointerup", {
        clientX: betaRect.left + betaRect.width / 2,
        clientY: betaRect.top + betaRect.height / 2,
      });
      betaButton.dispatchEvent(
        new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }),
      );
    });
    expect(onActivate).toHaveBeenCalledExactlyOnceWith(fileB);
    expect(betaButton.closest("[data-selected-tab]")).toBeNull();

    // Switch back to a.ts, then double-click inactive preview tab b.ts to activate AND keep open.
    await userEvent.click(alphaButton);
    expect(onActivate).toHaveBeenLastCalledWith(fileA);
    await userEvent.dblClick(betaButton);
    expect(onActivate).toHaveBeenLastCalledWith(fileB);
    expect(onKeepFile).toHaveBeenCalledExactlyOnceWith("src/b.ts");

    // Single-tab horizontal drag still reorders cleanly.
    onMoveSurfaces.mockClear();
    const alphaRect = alphaButton.getBoundingClientRect();
    const updatedGammaRect = gammaButton.getBoundingClientRect();
    await dragTabHorizontally(
      alphaButton,
      { x: alphaRect.left + alphaRect.width / 2, y: alphaRect.top + alphaRect.height / 2 },
      {
        x: updatedGammaRect.left + updatedGammaRect.width / 2,
        y: updatedGammaRect.top + updatedGammaRect.height / 2,
      },
    );
    expect(onMoveSurfaces).toHaveBeenCalledWith([fileA.id], fileC.id);
  });

  it("expands vertical hit targets without vertical scroll overflow and preserves desktop drag-region split", async () => {
    const fileA = fileSurface("src/alpha.ts");
    const fileB = fileSurface("src/beta.ts");
    const onActivate = vi.fn();
    await using screen = await render(
      <ControlledRightPanelTabs
        initialActive={fileA}
        surfaces={[fileA, fileB]}
        overrides={{ onActivate }}
      />,
    );

    const tabbar = screen.container.querySelector<HTMLElement>("[data-right-panel-tabbar]")!;
    const tabList = screen.container.querySelector<HTMLElement>("[data-right-panel-tab-list]")!;
    const viewport = tabList.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]')!;
    const cluster = screen.container.querySelector<HTMLElement>("[data-right-panel-tab-cluster]")!;
    const betaButton = screen.getByRole("button", { name: "beta.ts" }).element();
    const betaTab = betaButton.closest<HTMLElement>("[data-active-tab]")!;

    // Vertical hit area extends above and below the 28px tab pill without causing vertical scroll.
    const tabRect = betaTab.getBoundingClientRect();
    expect(tabRect.height).toBeGreaterThanOrEqual(28);
    expect(viewport.scrollHeight).toBeLessThanOrEqual(viewport.clientHeight);
    const centerX = tabRect.left + tabRect.width / 2;
    expect(document.elementFromPoint(centerX, tabRect.top - 4)).toBe(betaButton);
    expect(document.elementFromPoint(centerX, tabRect.bottom + 4)).toBe(betaButton);

    // Clicking 4px above the visual pill hits the tab button and switches immediately.
    const aboveTarget = document.elementFromPoint(centerX, tabRect.top - 4)!;
    await act(() => {
      dispatchPointer(aboveTarget, "pointerdown", { clientX: centerX, clientY: tabRect.top - 4 });
      dispatchPointer(document, "pointerup", { clientX: centerX, clientY: tabRect.top - 4 });
    });
    expect(onActivate).toHaveBeenCalledExactlyOnceWith(fileB);

    // Desktop titlebar: tabbar is drag, cluster covering tabs + "+" is no-drag, right blank space stays draggable.
    const appRegion = (el: Element) => getComputedStyle(el).getPropertyValue("-webkit-app-region");
    expect(appRegion(tabbar)).toBe("drag");
    expect(appRegion(cluster)).toBe("no-drag");
    const clusterRect = cluster.getBoundingClientRect();
    const tabbarRect = tabbar.getBoundingClientRect();
    expect(clusterRect.height).toBeCloseTo(tabbarRect.height, 1);
    // Empty space to the right of the tab cluster sits outside the no-drag cluster.
    expect(clusterRect.right).toBeLessThan(tabList.getBoundingClientRect().right - 20);
    expect(appRegion(cluster.parentElement!)).not.toBe("no-drag");

    // Under WCO 40px minimum topbar height, expanded vertical hit target still causes zero vertical overflow.
    tabbar.style.setProperty("--workspace-topbar-height", "40px");
    await vi.waitFor(() => {
      expect(tabbar.getBoundingClientRect().height).toBeCloseTo(40, 1);
    });
    expect(viewport.scrollHeight).toBeLessThanOrEqual(viewport.clientHeight);

    // When tabs overflow, the clipped scroll strip owns no-drag and resets descendants (Electron 44 rule).
    const manyFiles = Array.from({ length: 8 }, (_, index) =>
      fileSurface(`src/long-module-name-${index}.ts`),
    );
    await screen.rerender(
      <ControlledRightPanelTabs
        initialActive={manyFiles[0]!}
        surfaces={manyFiles}
        overrides={{ onActivate }}
      />,
    );
    await vi.waitFor(() => {
      expect(tabList.hasAttribute("data-drag-region-clipped-no-drag")).toBe(true);
    });
    expect(appRegion(tabList)).toBe("no-drag");
    expect(appRegion(cluster)).not.toBe("no-drag");
  });
});

describe("right-panel split panes", () => {
  it("renders document and side-chat panes simultaneously, owns drag-region only on top panes, and places layoutControls once on top-right", async () => {
    const docA = fileSurface("docs/spec.md");
    const sideChat: RightPanelSurface = {
      id: "thread:side-chat-1",
      kind: "thread",
      threadId: ThreadId.make("side-chat-1"),
    };
    const horizontalSplit = splitPaneInLayout(
      { isOpen: true, surfaces: [docA, sideChat], activeSurfaceId: sideChat.id },
      DEFAULT_RIGHT_PANEL_PANE_ID,
      "right",
    );
    const verticalSplit = splitPaneInLayout(
      { isOpen: true, surfaces: [docA, sideChat], activeSurfaceId: sideChat.id },
      DEFAULT_RIGHT_PANEL_PANE_ID,
      "bottom",
    );
    const onSplitPane = vi.fn();

    await using screen = await render(
      <div style={{ width: 720, height: 520, display: "flex" }}>
        {panel(sideChat, [docA, sideChat], {
          layout: horizontalSplit.layout,
          focusedPaneId: horizontalSplit.focusedPaneId,
          onSplitPane,
          layoutControls: <button data-testid="layout-control">Maximize</button>,
          renderSurfaceContent: ({ paneId, surface }) => (
            <div data-testid={`pane-body-${paneId}`}>{surface?.id ?? "empty"}</div>
          ),
        })}
      </div>,
    );

    expect(screen.container.querySelectorAll("[data-right-panel-pane]")).toHaveLength(2);
    expect(screen.getByTestId("pane-body-pane:0").element().textContent).toBe(docA.id);
    expect(screen.getByTestId("pane-body-pane:1").element().textContent).toBe(sideChat.id);
    // layoutControls appears once on the top-right pane only.
    expect(screen.container.querySelectorAll('[data-testid="layout-control"]')).toHaveLength(1);
    const pane1 = screen.container.querySelector<HTMLElement>('[data-right-panel-pane="pane:1"]')!;
    expect(pane1.getAttribute("data-right-panel-focused-pane")).toBe("true");
    expect(pane1.querySelector('[data-testid="layout-control"]')).not.toBeNull();

    // Vertical split: top pane has drag-region; bottom stacked pane must NOT have drag-region.
    await screen.rerender(
      <div style={{ width: 720, height: 520, display: "flex" }}>
        {panel(sideChat, [docA, sideChat], {
          layout: verticalSplit.layout,
          focusedPaneId: verticalSplit.focusedPaneId,
          onSplitPane,
          layoutControls: <button data-testid="layout-control">Maximize</button>,
          renderSurfaceContent: ({ paneId, surface }) => (
            <div data-testid={`pane-body-${paneId}`}>{surface?.id ?? "empty"}</div>
          ),
        })}
      </div>,
    );
    const tabbars = screen.container.querySelectorAll<HTMLElement>("[data-right-panel-tabbar]");
    expect(tabbars).toHaveLength(2);
    expect(tabbars[0]!.classList.contains("drag-region")).toBe(true);
    expect(tabbars[1]!.classList.contains("drag-region")).toBe(false);
    expect(screen.container.querySelectorAll('[data-testid="layout-control"]')).toHaveLength(1);

    // Narrow sheet mode flattens to a single pane without mutating the persisted layout prop.
    await screen.rerender(
      <div style={{ width: 720, height: 520, display: "flex" }}>
        {panel(sideChat, [docA, sideChat], {
          mode: "sheet",
          layout: verticalSplit.layout,
          focusedPaneId: verticalSplit.focusedPaneId,
          renderSurfaceContent: ({ paneId, surface }) => (
            <div data-testid={`pane-body-${paneId}`}>{surface?.id ?? "empty"}</div>
          ),
        })}
      </div>,
    );
    expect(screen.container.querySelectorAll("[data-right-panel-pane]")).toHaveLength(1);
    expect(verticalSplit.layout?.type).toBe("split");
  });

  it("resizes split dividers on both axes, toggles browser pointer shield, and resets to equal sizes on double-click", async () => {
    const docA = fileSurface("docs/a.md");
    const docB = fileSurface("docs/b.md");
    const hSplit = splitPaneInLayout(
      { isOpen: true, surfaces: [docA, docB], activeSurfaceId: docB.id },
      DEFAULT_RIGHT_PANEL_PANE_ID,
      "right",
    );
    const onResizeSplit = vi.fn();

    await using screen = await render(
      <div style={{ width: 640, height: 480, display: "flex" }}>
        {panel(docB, [docA, docB], {
          maximized: true,
          layout: hSplit.layout,
          focusedPaneId: hSplit.focusedPaneId,
          onResizeSplit,
          renderSurfaceContent: ({ paneId, surface }) => (
            <div data-testid={`pane-body-${paneId}`}>{surface?.id}</div>
          ),
        })}
      </div>,
    );

    const separator = screen.getByRole("separator", { name: "Resize horizontal split" }).element();
    using _hCapture = vi.spyOn(separator, "setPointerCapture").mockImplementation(() => {});
    const sepRect = separator.getBoundingClientRect();
    const startX = sepRect.left + sepRect.width / 2;
    const startY = sepRect.top + sepRect.height / 2;

    expect(useBrowserSurfaceStore.getState().pointerShieldCount).toBe(0);
    await act(async () => {
      dispatchPointer(separator, "pointerdown", { clientX: startX, clientY: startY });
      await new Promise((resolve) => requestAnimationFrame(resolve));
    });
    expect(useBrowserSurfaceStore.getState().pointerShieldCount).toBe(1);

    await act(async () => {
      dispatchPointer(separator, "pointermove", { clientX: startX + 80, clientY: startY });
      await new Promise((resolve) => requestAnimationFrame(resolve));
    });
    // Does not commit to store on every move frame.
    expect(onResizeSplit).not.toHaveBeenCalled();

    await act(async () => {
      dispatchPointer(separator, "pointerup", { clientX: startX + 80, clientY: startY });
      await new Promise((resolve) => requestAnimationFrame(resolve));
    });
    expect(useBrowserSurfaceStore.getState().pointerShieldCount).toBe(0);
    expect(onResizeSplit).toHaveBeenCalledTimes(1);
    const [splitId, sizes] = onResizeSplit.mock.calls[0] as [string, readonly number[]];
    expect(splitId).toBe(hSplit.layout?.id);
    expect(sizes[0]!).toBeGreaterThan(55);
    expect(sizes[0]! + sizes[1]!).toBeCloseTo(100, 4);

    // Double-click resets to equal [50, 50].
    onResizeSplit.mockClear();
    await userEvent.dblClick(separator);
    expect(onResizeSplit).toHaveBeenCalledExactlyOnceWith(hSplit.layout?.id, [50, 50]);

    // Vertical separator works along the Y axis too.
    const vSplit = splitPaneInLayout(
      { isOpen: true, surfaces: [docA, docB], activeSurfaceId: docB.id },
      DEFAULT_RIGHT_PANEL_PANE_ID,
      "bottom",
    );
    onResizeSplit.mockClear();
    await screen.rerender(
      <div style={{ width: 640, height: 480, display: "flex" }}>
        {panel(docB, [docA, docB], {
          maximized: true,
          layout: vSplit.layout,
          focusedPaneId: vSplit.focusedPaneId,
          onResizeSplit,
          renderSurfaceContent: ({ paneId, surface }) => (
            <div data-testid={`pane-body-${paneId}`}>{surface?.id}</div>
          ),
        })}
      </div>,
    );
    const vSep = screen.getByRole("separator", { name: "Resize vertical split" }).element();
    using _vCapture = vi.spyOn(vSep, "setPointerCapture").mockImplementation(() => {});
    const vRect = vSep.getBoundingClientRect();
    await act(async () => {
      dispatchPointer(vSep, "pointerdown", {
        clientX: vRect.left + vRect.width / 2,
        clientY: vRect.top + vRect.height / 2,
      });
      dispatchPointer(vSep, "pointermove", {
        clientX: vRect.left + vRect.width / 2,
        clientY: vRect.top + vRect.height / 2 + 60,
      });
      await new Promise((resolve) => requestAnimationFrame(resolve));
      dispatchPointer(vSep, "pointerup", {
        clientX: vRect.left + vRect.width / 2,
        clientY: vRect.top + vRect.height / 2 + 60,
      });
    });
    expect(onResizeSplit).toHaveBeenCalledTimes(1);
    const [, vSizes] = onResizeSplit.mock.calls[0] as [string, readonly number[]];
    expect(vSizes[0]!).toBeGreaterThan(55);
  });

  it("supports pure vertical tab drag to edge-split and cross-pane drop while rejecting self-full-pane edge drops", async () => {
    const docA = fileSurface("docs/a.md");
    const docB = fileSurface("docs/b.md");
    const onSplitSurfacesToEdge = vi.fn();
    const onMoveSurfacesToPane = vi.fn();

    await using screen = await render(
      <div style={{ width: 640, height: 480, display: "flex" }}>
        {panel(docA, [docA, docB], {
          onSplitSurfacesToEdge,
          onMoveSurfacesToPane,
          renderSurfaceContent: ({ paneId, surface }) => (
            <div data-testid={`pane-body-${paneId}`} className="h-full w-full">
              {surface?.id}
            </div>
          ),
        })}
      </div>,
    );

    const body = screen.getByTestId("pane-body-pane:0").element();
    const bodyRect = body.getBoundingClientRect();
    const betaButton = screen.getByRole("button", { name: "b.md" }).element();
    const betaRect = betaButton.getBoundingClientRect();
    const startX = betaRect.left + betaRect.width / 2;
    const startY = betaRect.top + betaRect.height / 2;

    // Pure vertical drag (dx = 0, dy > 24) activates TabPointerSensor and drops on the bottom edge.
    const bottomDropX = bodyRect.left + bodyRect.width / 2;
    const bottomDropY = bodyRect.bottom - 20;
    await act(async () => {
      dispatchPointer(betaButton, "pointerdown", { clientX: startX, clientY: startY });
      dispatchPointer(document, "pointermove", { clientX: startX, clientY: startY + 36 });
      await new Promise((resolve) => requestAnimationFrame(resolve));
    });
    expect(useBrowserSurfaceStore.getState().pointerShieldCount).toBe(1);

    await act(async () => {
      dispatchPointer(document, "pointermove", { clientX: bottomDropX, clientY: bottomDropY });
      await new Promise((resolve) => requestAnimationFrame(resolve));
    });
    expect(
      screen.container
        .querySelector("[data-right-panel-drop-preview]")
        ?.getAttribute("data-right-panel-drop-preview"),
    ).toBe("bottom");

    await act(async () => {
      dispatchPointer(document, "pointerup", { clientX: bottomDropX, clientY: bottomDropY });
      await new Promise((resolve) => requestAnimationFrame(resolve));
    });
    expect(useBrowserSurfaceStore.getState().pointerShieldCount).toBe(0);
    expect(onSplitSurfacesToEdge).toHaveBeenCalledExactlyOnceWith(
      [docB.id],
      DEFAULT_RIGHT_PANEL_PANE_ID,
      "bottom",
    );

    // Wait past post-drag click cleanup.
    await new Promise((resolve) => setTimeout(resolve, 60));

    // When a pane has only one tab, dragging it to its own edge must not split.
    onSplitSurfacesToEdge.mockClear();
    await screen.rerender(
      <div style={{ width: 640, height: 480, display: "flex" }}>
        {panel(docA, [docA], {
          onSplitSurfacesToEdge,
          onMoveSurfacesToPane,
          renderSurfaceContent: ({ paneId, surface }) => (
            <div data-testid={`pane-body-${paneId}`} className="h-full w-full">
              {surface?.id}
            </div>
          ),
        })}
      </div>,
    );
    const soloButton = screen.getByRole("button", { name: "a.md" }).element();
    const soloRect = soloButton.getBoundingClientRect();
    await act(async () => {
      dispatchPointer(soloButton, "pointerdown", {
        clientX: soloRect.left + soloRect.width / 2,
        clientY: soloRect.top + soloRect.height / 2,
      });
      dispatchPointer(document, "pointermove", {
        clientX: soloRect.left + soloRect.width / 2,
        clientY: soloRect.top + soloRect.height / 2 + 40,
      });
      await new Promise((resolve) => requestAnimationFrame(resolve));
      dispatchPointer(document, "pointermove", { clientX: bottomDropX, clientY: bottomDropY });
      await new Promise((resolve) => requestAnimationFrame(resolve));
    });
    expect(screen.container.querySelector("[data-right-panel-drop-preview]")).toBeNull();
    await act(async () => {
      dispatchPointer(document, "pointerup", { clientX: bottomDropX, clientY: bottomDropY });
    });
    expect(onSplitSurfacesToEdge).not.toHaveBeenCalled();

    // Pure vertical cross-pane drag from top pane onto bottom pane moves the tab atomically.
    await new Promise((resolve) => setTimeout(resolve, 60));
    const docC = fileSurface("docs/c.md");
    const vSplit = splitPaneInLayout(
      { isOpen: true, surfaces: [docA, docB, docC], activeSurfaceId: docC.id },
      DEFAULT_RIGHT_PANEL_PANE_ID,
      "bottom",
    );
    await screen.rerender(
      <div style={{ width: 640, height: 480, display: "flex" }}>
        {panel(docC, [docA, docB, docC], {
          layout: vSplit.layout,
          focusedPaneId: vSplit.focusedPaneId,
          onSplitSurfacesToEdge,
          onMoveSurfacesToPane,
          renderSurfaceContent: ({ paneId, surface }) => (
            <div data-testid={`pane-body-${paneId}`} className="h-full w-full">
              {surface?.id}
            </div>
          ),
        })}
      </div>,
    );
    const topTab = screen.getByRole("button", { name: "b.md" }).element();
    const topRect = topTab.getBoundingClientRect();
    const bottomBody = screen.getByTestId("pane-body-pane:1").element();
    const bottomRect = bottomBody.getBoundingClientRect();
    const centerX = bottomRect.left + bottomRect.width / 2;
    const centerY = bottomRect.top + bottomRect.height / 2;

    await act(async () => {
      dispatchPointer(topTab, "pointerdown", {
        clientX: topRect.left + topRect.width / 2,
        clientY: topRect.top + topRect.height / 2,
      });
      dispatchPointer(document, "pointermove", {
        clientX: topRect.left + topRect.width / 2,
        clientY: topRect.top + topRect.height / 2 + 36,
      });
      await new Promise((resolve) => requestAnimationFrame(resolve));
      dispatchPointer(document, "pointermove", { clientX: centerX, clientY: centerY });
      await new Promise((resolve) => requestAnimationFrame(resolve));
    });
    expect(
      screen.container
        .querySelector("[data-right-panel-drop-preview]")
        ?.getAttribute("data-right-panel-drop-preview"),
    ).toBe("center");
    await act(async () => {
      dispatchPointer(document, "pointerup", { clientX: centerX, clientY: centerY });
    });
    expect(onMoveSurfacesToPane).toHaveBeenCalledExactlyOnceWith([docB.id], "pane:1");
  });

  it("scopes tab context menu closes to the target pane, closes empty launcher panes, and tracks focus", async () => {
    const docA = fileSurface("docs/a.md");
    const docB = fileSurface("docs/b.md");
    const docC = fileSurface("docs/c.md");
    const siblingTerm: RightPanelSurface = {
      id: "terminal:term-1",
      kind: "terminal",
      resourceId: "term-1",
      terminalIds: ["term-1"],
      activeTerminalId: "term-1",
    };
    const splitLayout: RightPanelLayoutNode = {
      type: "split",
      id: "split:0",
      direction: "horizontal",
      sizes: [50, 50],
      children: [
        {
          type: "pane",
          id: "pane:0",
          surfaceIds: [docA.id, docB.id, docC.id],
          activeSurfaceId: docA.id,
        },
        {
          type: "pane",
          id: "pane:1",
          surfaceIds: [siblingTerm.id],
          activeSurfaceId: siblingTerm.id,
        },
      ],
    };

    const onCloseSelectedSurfaces = vi.fn();
    const onCloseOtherSurfaces = vi.fn();
    const onClosePane = vi.fn();
    const onFocusPane = vi.fn();
    const onSplitSurface = vi.fn();
    showContextMenu.mockReset();

    await using screen = await render(
      <div style={{ width: 720, height: 480, display: "flex" }}>
        {panel(docA, [docA, docB, docC, siblingTerm], {
          layout: splitLayout,
          focusedPaneId: "pane:0",
          onCloseSelectedSurfaces,
          onCloseOtherSurfaces,
          onClosePane,
          onFocusPane,
          onSplitSurface,
          renderSurfaceContent: ({ paneId, surface }) => (
            <div data-testid={`pane-body-${paneId}`}>{surface?.id}</div>
          ),
        })}
      </div>,
    );

    // Clicking inside pane:1 focuses pane:1.
    await userEvent.click(screen.getByTestId("pane-body-pane:1"));
    expect(onFocusPane).toHaveBeenCalledWith("pane:1");

    // Context menu "Close others" on pane:0 closes ONLY pane:0's other tabs (never touches siblingTerm in pane:1).
    showContextMenu.mockResolvedValueOnce("close-others");
    await userEvent.click(screen.getByRole("button", { name: "a.md" }), { button: "right" });
    await vi.waitFor(() => {
      expect(onCloseSelectedSurfaces).toHaveBeenCalledTimes(1);
    });
    expect(onCloseSelectedSurfaces).toHaveBeenLastCalledWith([docB, docC]);
    expect(onCloseOtherSurfaces).not.toHaveBeenCalled();

    // Context menu "Close pane" on pane:0 closes ONLY pane:0's tabs.
    showContextMenu.mockResolvedValueOnce("close-pane");
    await userEvent.click(screen.getByRole("button", { name: "a.md" }), { button: "right" });
    await vi.waitFor(() => {
      expect(onCloseSelectedSurfaces).toHaveBeenCalledTimes(2);
    });
    expect(onCloseSelectedSurfaces).toHaveBeenLastCalledWith([docA, docB, docC]);

    // Context menu "Split down" triggers onSplitSurface.
    showContextMenu.mockResolvedValueOnce("split-down");
    await userEvent.click(screen.getByRole("button", { name: "b.md" }), { button: "right" });
    await vi.waitFor(() => {
      expect(onSplitSurface).toHaveBeenCalledExactlyOnceWith(docB, "bottom");
    });

    // Empty launcher pane shows Close pane button and calls onClosePane.
    const launcherSplit = splitPaneInLayout(
      { isOpen: true, surfaces: [docA], activeSurfaceId: docA.id },
      DEFAULT_RIGHT_PANEL_PANE_ID,
      "right",
    );
    await screen.rerender(
      <div style={{ width: 720, height: 480, display: "flex" }}>
        {panel(docA, [docA], {
          layout: launcherSplit.layout,
          focusedPaneId: launcherSplit.focusedPaneId,
          onClosePane,
          onSplitPane: vi.fn(),
          renderSurfaceContent: ({ paneId, surface }) => (
            <div data-testid={`pane-body-${paneId}`}>{surface?.id ?? "empty-launcher"}</div>
          ),
        })}
      </div>,
    );
    await userEvent.click(screen.getByRole("button", { name: "Close split pane" }));
    expect(onClosePane).toHaveBeenCalledExactlyOnceWith("pane:1");
  });

  it("keeps narrow sheet-mode bulk closes and focusedPaneId scoped to real split panes", async () => {
    const docA = fileSurface("docs/a.md");
    const docB = fileSurface("docs/b.md");
    const siblingTerm: RightPanelSurface = {
      id: "terminal:term-1",
      kind: "terminal",
      resourceId: "term-1",
      terminalIds: ["term-1"],
      activeTerminalId: "term-1",
    };
    const splitLayout: RightPanelLayoutNode = {
      type: "split",
      id: "split:0",
      direction: "horizontal",
      sizes: [50, 50],
      children: [
        {
          type: "pane",
          id: "pane:0",
          surfaceIds: [docA.id, docB.id],
          activeSurfaceId: docA.id,
        },
        {
          type: "pane",
          id: "pane:1",
          surfaceIds: [siblingTerm.id],
          activeSurfaceId: siblingTerm.id,
        },
      ],
    };

    const onCloseSelectedSurfaces = vi.fn();
    const onCloseOtherSurfaces = vi.fn();
    showContextMenu.mockReset();

    const handleRef: { current: RightPanelTabsHandle | null } = { current: null };
    function SheetHarness() {
      const ref = useRef<RightPanelTabsHandle>(null);
      return (
        <RightPanelTabs
          ref={(instance) => {
            ref.current = instance;
            handleRef.current = instance;
          }}
          {...(panel(docA, [docA, docB, siblingTerm], {
            mode: "sheet",
            layout: splitLayout,
            focusedPaneId: "pane:1",
            onCloseSelectedSurfaces,
            onCloseOtherSurfaces,
          }).props as RightPanelTabsProps)}
        />
      );
    }

    await using screen = await render(<SheetHarness />);
    expect(handleRef.current?.getFocusedPaneId()).toBe("pane:1");

    // Right-clicking a.md in sheet mode and choosing "Close others" only closes b.md (pane:0), never siblingTerm (pane:1).
    showContextMenu.mockResolvedValueOnce("close-others");
    await userEvent.click(screen.getByRole("button", { name: "a.md" }), { button: "right" });
    await vi.waitFor(() => {
      expect(onCloseSelectedSurfaces).toHaveBeenCalledTimes(1);
    });
    expect(onCloseSelectedSurfaces).toHaveBeenLastCalledWith([docB]);
    expect(onCloseOtherSurfaces).not.toHaveBeenCalled();
  });

  it("keeps self-drop and invalid-drop as no-ops with production onMoveSurfacesToPane and reorders cleanly across tabs", async () => {
    const fileA = fileSurface("src/very-long-alpha-module.ts");
    const fileB = fileSurface("src/beta.ts");
    const fileC = fileSurface("src/gamma.ts");
    const onMoveSurfacesToPane = vi.fn();
    const onSplitSurfacesToEdge = vi.fn();

    await using screen = await render(
      <div style={{ width: 640, height: 480, display: "flex" }}>
        {panel(fileA, [fileA, fileB, fileC], {
          maximized: true,
          layoutControls: <span />,
          onMoveSurfacesToPane,
          onSplitSurfacesToEdge,
          renderSurfaceContent: ({ paneId, surface }) => (
            <div data-testid={`pane-body-${paneId}`} className="h-full w-full">
              {surface?.id}
            </div>
          ),
        })}
      </div>,
    );

    const alphaButton = screen.getByRole("button", { name: "very-long-alpha-module.ts" }).element();
    const gammaButton = screen.getByRole("button", { name: "gamma.ts" }).element();
    const alphaRect = alphaButton.getBoundingClientRect();
    const gammaRect = gammaButton.getBoundingClientRect();

    // Dragging A horizontally 20px while staying inside A's own tab width must be a no-op (NOT append to end).
    const startX = alphaRect.left + 12;
    const startY = alphaRect.top + alphaRect.height / 2;
    await act(async () => {
      dispatchPointer(alphaButton, "pointerdown", { clientX: startX, clientY: startY });
      dispatchPointer(document, "pointermove", { clientX: startX + 20, clientY: startY });
      await new Promise((resolve) => requestAnimationFrame(resolve));
    });
    await act(async () => {
      dispatchPointer(document, "pointerup", { clientX: startX + 20, clientY: startY });
      await new Promise((resolve) => requestAnimationFrame(resolve));
    });
    expect(onMoveSurfacesToPane).not.toHaveBeenCalled();

    await new Promise((resolve) => setTimeout(resolve, 60));

    // Dragging A horizontally onto C calls onMoveSurfacesToPane targeting C with explicit placement.
    await act(async () => {
      dispatchPointer(alphaButton, "pointerdown", { clientX: startX, clientY: startY });
      dispatchPointer(document, "pointermove", { clientX: startX + 12, clientY: startY });
      await new Promise((resolve) => requestAnimationFrame(resolve));
    });
    await act(async () => {
      dispatchPointer(document, "pointermove", {
        clientX: gammaRect.right - 4,
        clientY: gammaRect.top + gammaRect.height / 2,
      });
      await new Promise((resolve) => requestAnimationFrame(resolve));
    });
    await act(async () => {
      dispatchPointer(document, "pointerup", {
        clientX: gammaRect.right - 4,
        clientY: gammaRect.top + gammaRect.height / 2,
      });
      await new Promise((resolve) => requestAnimationFrame(resolve));
    });
    expect(onMoveSurfacesToPane).toHaveBeenCalledExactlyOnceWith(
      [fileA.id],
      DEFAULT_RIGHT_PANEL_PANE_ID,
      fileC.id,
      "after",
    );

    await new Promise((resolve) => setTimeout(resolve, 60));

    // Dropping outside the panel (invalid target) must NOT fall back to closestCenter.
    onMoveSurfacesToPane.mockClear();
    await act(async () => {
      dispatchPointer(alphaButton, "pointerdown", { clientX: startX, clientY: startY });
      dispatchPointer(document, "pointermove", { clientX: startX + 12, clientY: startY });
      await new Promise((resolve) => requestAnimationFrame(resolve));
    });
    await act(async () => {
      dispatchPointer(document, "pointermove", { clientX: 9999, clientY: 9999 });
      await new Promise((resolve) => requestAnimationFrame(resolve));
    });
    await act(async () => {
      dispatchPointer(document, "pointerup", { clientX: 9999, clientY: 9999 });
      await new Promise((resolve) => requestAnimationFrame(resolve));
    });
    expect(onMoveSurfacesToPane).not.toHaveBeenCalled();
  });

  it("cleans up TabPointerSensor on blur, ignores foreign pointerIds, and collapses narrow-pane split controls", async () => {
    const fileA = fileSurface("src/alpha.ts");
    const fileB = fileSurface("src/beta.ts");
    const onMoveSurfacesToPane = vi.fn();
    const onSplitPane = vi.fn();
    const onSplitSurface = vi.fn();
    showContextMenu.mockReset();

    await using screen = await render(
      <div style={{ width: 220, height: 480, display: "flex" }}>
        {panel(fileA, [fileA, fileB], {
          maximized: true,
          onMoveSurfacesToPane,
          onSplitPane,
          onSplitSurface,
          renderSurfaceContent: ({ paneId, surface }) => (
            <div data-testid={`pane-body-${paneId}`} className="h-full w-full">
              {surface?.id}
            </div>
          ),
        })}
      </div>,
    );

    // Narrow 220px pane collapses header split buttons so tabs stay usable, and disables Split right in context menu.
    await vi.waitFor(() => {
      expect(screen.container.querySelector('[aria-label="Split pane right"]')).toBeNull();
    });
    showContextMenu.mockResolvedValueOnce(null);
    await userEvent.click(screen.getByRole("button", { name: "alpha.ts" }), { button: "right" });
    await vi.waitFor(() => {
      expect(showContextMenu).toHaveBeenCalledTimes(1);
    });
    const menuItems = showContextMenu.mock.calls[0]?.[0] as Array<{
      id: string;
      disabled?: boolean;
    }>;
    expect(menuItems.find((item) => item.id === "split-right")?.disabled).toBe(true);
    expect(menuItems.find((item) => item.id === "split-down")?.disabled).toBe(false);

    // Foreign pointerId cannot activate or finish another pointer's press, and window blur cleans up contextmenu blocking.
    const betaButton = screen.getByRole("button", { name: "beta.ts" }).element();
    const betaRect = betaButton.getBoundingClientRect();
    const startX = betaRect.left + betaRect.width / 2;
    const startY = betaRect.top + betaRect.height / 2;
    await act(async () => {
      dispatchPointer(betaButton, "pointerdown", {
        clientX: startX,
        clientY: startY,
        pointerId: 1,
      });
      // Foreign pointer 99 moves far and releases -> ignored!
      dispatchPointer(document, "pointermove", {
        clientX: startX + 80,
        clientY: startY,
        pointerId: 99,
      });
      dispatchPointer(document, "pointerup", {
        clientX: startX + 80,
        clientY: startY,
        pointerId: 99,
      });
      await new Promise((resolve) => requestAnimationFrame(resolve));
    });
    expect(useBrowserSurfaceStore.getState().pointerShieldCount).toBe(0);

    // Window blur cancels the pending sensor and removes the global contextmenu preventDefault listener.
    await act(() => {
      window.dispatchEvent(new Event("blur"));
    });
    const ctxEvent = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
    window.dispatchEvent(ctxEvent);
    expect(ctxEvent.defaultPrevented).toBe(false);
    expect(onMoveSurfacesToPane).not.toHaveBeenCalled();
  });

  it("matches narrow sheet-mode tab order to real pane order, handles scrolled tab drag without offset drift, and keeps 180px top-right tabs usable", async () => {
    const fileA = fileSurface("docs/a.md");
    const fileB = fileSurface("docs/b.md");
    const fileD = fileSurface("docs/d.md");
    // Flat surfaces order differs from reordered pane:0 order [B, browser, A].
    const reorderedLayout: RightPanelLayoutNode = {
      type: "split",
      id: "split:0",
      direction: "horizontal",
      sizes: [50, 50],
      children: [
        {
          type: "pane",
          id: "pane:0",
          surfaceIds: [fileB.id, BROWSER_SURFACE.id, fileA.id],
          activeSurfaceId: fileB.id,
        },
        {
          type: "pane",
          id: "pane:1",
          surfaceIds: [fileD.id],
          activeSurfaceId: fileD.id,
        },
      ],
    };
    const onCloseSelectedSurfaces = vi.fn();
    showContextMenu.mockReset();

    await using screen = await render(
      panel(fileB, [BROWSER_SURFACE, fileA, fileB, fileD], {
        mode: "sheet",
        layout: reorderedLayout,
        focusedPaneId: "pane:0",
        onCloseSelectedSurfaces,
      }),
    );

    const renderedTabIds = Array.from(
      screen.container.querySelectorAll<HTMLElement>("[data-right-panel-tab-id]"),
    ).map((el) => el.dataset.rightPanelTabId);
    expect(renderedTabIds).toEqual([fileB.id, BROWSER_SURFACE.id, fileA.id, fileD.id]);

    showContextMenu.mockResolvedValueOnce("close-to-right");
    await userEvent.click(screen.getByRole("button", { name: "b.md" }), { button: "right" });
    await vi.waitFor(() => {
      expect(onCloseSelectedSurfaces).toHaveBeenCalledTimes(1);
    });
    expect(onCloseSelectedSurfaces).toHaveBeenLastCalledWith([BROWSER_SURFACE, fileA]);

    // Scrolled tab bar drag: raw viewport coordinates hit the exact target tab without double scroll compensation.
    const manyFiles = Array.from({ length: 8 }, (_, index) =>
      fileSurface(`src/module-item-${index}.ts`),
    );
    const onMoveSurfacesToPane = vi.fn();
    await screen.rerender(
      <div style={{ width: 380, height: 420, display: "flex" }}>
        {panel(manyFiles[3]!, manyFiles, {
          maximized: true,
          layoutControls: <span />,
          onMoveSurfacesToPane,
          renderSurfaceContent: ({ paneId, surface }) => (
            <div data-testid={`pane-body-${paneId}`} className="h-full w-full">
              {surface?.id}
            </div>
          ),
        })}
      </div>,
    );
    const viewport = screen.container.querySelector<HTMLElement>(
      '[data-right-panel-tab-list] [data-slot="scroll-area-viewport"]',
    )!;
    viewport.scrollLeft = 120;
    viewport.dispatchEvent(new Event("scroll"));
    await new Promise((resolve) => requestAnimationFrame(resolve));
    expect(viewport.scrollLeft).toBeGreaterThanOrEqual(100);

    const sourceTab = screen.container.querySelector<HTMLElement>(
      `[data-right-panel-tab-id="${manyFiles[1]!.id}"]`,
    )!;
    const targetTab = screen.container.querySelector<HTMLElement>(
      `[data-right-panel-tab-id="${manyFiles[2]!.id}"]`,
    )!;
    const vpRect = viewport.getBoundingClientRect();
    const srcRect = sourceTab.getBoundingClientRect();
    const tgtRect = targetTab.getBoundingClientRect();
    expect(tgtRect.left).toBeGreaterThanOrEqual(vpRect.left);
    expect(tgtRect.right).toBeLessThanOrEqual(vpRect.right);
    const startX = Math.max(srcRect.left, vpRect.left) + 12;
    const startY = srcRect.top + srcRect.height / 2;
    const dropX = tgtRect.left + tgtRect.width * 0.75;
    const dropY = tgtRect.top + tgtRect.height / 2;

    await act(async () => {
      dispatchPointer(sourceTab, "pointerdown", { clientX: startX, clientY: startY });
      dispatchPointer(document, "pointermove", { clientX: startX + 12, clientY: startY });
      await new Promise((resolve) => requestAnimationFrame(resolve));
    });
    await act(async () => {
      dispatchPointer(document, "pointermove", { clientX: dropX, clientY: dropY });
      await new Promise((resolve) => requestAnimationFrame(resolve));
    });
    await act(async () => {
      dispatchPointer(document, "pointerup", { clientX: dropX, clientY: dropY });
      await new Promise((resolve) => requestAnimationFrame(resolve));
    });
    expect(onMoveSurfacesToPane).toHaveBeenCalledExactlyOnceWith(
      [manyFiles[1]!.id],
      DEFAULT_RIGHT_PANEL_PANE_ID,
      manyFiles[2]!.id,
      "after",
    );

    // 180px top-right pane collapses scroll arrows so the tab strip retains usable visible width (>= 48px).
    await screen.rerender(
      <div style={{ width: 180, height: 420, display: "flex" }}>
        {panel(manyFiles[0]!, manyFiles, {
          maximized: true,
          onSplitPane: vi.fn(),
        })}
      </div>,
    );
    await vi.waitFor(() => {
      expect(screen.container.querySelector('[aria-label="Scroll tabs left"]')).toBeNull();
    });
    const narrowViewport = screen.container.querySelector<HTMLElement>(
      '[data-right-panel-tab-list] [data-slot="scroll-area-viewport"]',
    )!;
    expect(narrowViewport.clientWidth).toBeGreaterThanOrEqual(48);

    // Under Windows/Linux Electron WCO (.wco + native controls inset), a 180px top-right pane stacks the
    // tab strip below the titlebar controls row so tabs retain full pane width (>= 120px) instead of 0px.
    await screen.rerender(
      <div
        className="wco"
        style={
          {
            width: 180,
            height: 420,
            display: "flex",
            "--workspace-native-controls-inset": "138px",
          } as React.CSSProperties
        }
      >
        {panel(manyFiles[0]!, manyFiles, {
          maximized: true,
          onSplitPane: vi.fn(),
        })}
      </div>,
    );
    await vi.waitFor(() => {
      expect(
        screen.container.querySelector('[data-right-panel-stacked-tabbar="true"]'),
      ).not.toBeNull();
    });
    const wcoViewport = screen.container.querySelector<HTMLElement>(
      '[data-right-panel-tab-list] [data-slot="scroll-area-viewport"]',
    )!;
    expect(wcoViewport.clientWidth).toBeGreaterThanOrEqual(120);
  });
});
