import "~/index.css";

import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import { useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { InputGroup, InputGroupAddon, InputGroupInput } from "~/components/ui/input-group";
import type { RightPanelSurface } from "~/rightPanelStore";
import { act, render } from "../../test/render";
import { RightPanelTabs, type RightPanelTabsProps } from "./RightPanelTabs";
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
    pointerType?: string;
    shiftKey?: boolean;
  },
) {
  target.dispatchEvent(
    new PointerEvent(type, {
      bubbles: true,
      cancelable: true,
      isPrimary: true,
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
