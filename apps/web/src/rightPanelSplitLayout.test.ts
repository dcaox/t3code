import { describe, expect, it } from "vite-plus/test";

import {
  DEFAULT_RIGHT_PANEL_PANE_ID,
  RIGHT_PANEL_MIN_PANE_PX,
  RIGHT_PANEL_SPLIT_DIVIDER_PX,
  closeEmptyPaneInLayout,
  computeSubtreeMinSizePx,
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
  type RightPanelLayoutSlice,
} from "./rightPanelSplitLayout";
import type { RightPanelSurface } from "./rightPanelStore";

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

function diffSurface(): RightPanelSurface {
  return { id: "diff", kind: "diff" };
}

function filesSurface(): RightPanelSurface {
  return { id: "files", kind: "files" };
}

describe("rightPanelSplitLayout", () => {
  it("resolves flat state as a single pane and reports visible surfaces", () => {
    const fileA = fileSurface("a.ts");
    const fileB = fileSurface("b.ts");
    const state: RightPanelLayoutSlice = {
      isOpen: true,
      surfaces: [fileA, fileB],
      activeSurfaceId: fileB.id,
    };

    const resolved = resolveRightPanelLayout(state);
    expect(resolved.isSplit).toBe(false);
    expect(resolved.focusedPaneId).toBe(DEFAULT_RIGHT_PANEL_PANE_ID);
    expect(resolved.panes).toEqual([
      {
        type: "pane",
        id: DEFAULT_RIGHT_PANEL_PANE_ID,
        surfaceIds: [fileA.id, fileB.id],
        activeSurfaceId: fileB.id,
      },
    ]);
    expect(visibleSurfaceIdsOfLayout(state)).toEqual([fileB.id]);
    expect(visibleSurfaceIdsOfLayout({ ...state, isOpen: false })).toEqual([]);
  });

  it("splits a multi-tab pane by moving its active tab and creates a launcher pane when only one tab exists", () => {
    const fileA = fileSurface("a.ts");
    const fileB = fileSurface("b.ts", "preview");

    // 2 tabs -> moves active tab into the new sibling pane and strips preview mode.
    const splitTwo = splitPaneInLayout(
      {
        isOpen: true,
        surfaces: [fileA, fileB],
        activeSurfaceId: fileB.id,
      },
      DEFAULT_RIGHT_PANEL_PANE_ID,
      "right",
    );
    expect(splitTwo.layout?.type).toBe("split");
    if (splitTwo.layout?.type !== "split") return expect.unreachable();
    expect(splitTwo.layout.direction).toBe("horizontal");
    expect(splitTwo.layout.sizes).toEqual([50, 50]);
    expect(splitTwo.focusedPaneId).toBe("pane:1");
    expect(splitTwo.activeSurfaceId).toBe(fileB.id);
    expect(visibleSurfaceIdsOfLayout(splitTwo)).toEqual([fileA.id, fileB.id]);
    const movedFileB = splitTwo.surfaces.find((surface) => surface.id === fileB.id);
    expect(movedFileB).not.toHaveProperty("tabMode");

    // 1 tab -> creates an explicit empty launcher pane beside it and focuses it.
    const splitOne = splitPaneInLayout(
      {
        isOpen: true,
        surfaces: [fileA],
        activeSurfaceId: fileA.id,
      },
      DEFAULT_RIGHT_PANEL_PANE_ID,
      "bottom",
    );
    expect(splitOne.layout?.type).toBe("split");
    if (splitOne.layout?.type !== "split") return expect.unreachable();
    expect(splitOne.layout.direction).toBe("vertical");
    expect(splitOne.layout.children[1]).toEqual({
      type: "pane",
      id: "pane:1",
      surfaceIds: [],
      activeSurfaceId: null,
      kind: "launcher",
    });
    expect(splitOne.focusedPaneId).toBe("pane:1");
    expect(splitOne.activeSurfaceId).toBeNull();

    // Splitting an empty launcher pane is a no-op.
    expect(splitPaneInLayout(splitOne, "pane:1", "right")).toBe(splitOne);
  });

  it("inserts same-direction splits flat into parent and wraps orthogonal splits", () => {
    const fileA = fileSurface("a.ts");
    const fileB = fileSurface("b.ts");
    const fileC = fileSurface("c.ts");

    const first = splitPaneInLayout(
      { isOpen: true, surfaces: [fileA, fileB, fileC], activeSurfaceId: fileC.id },
      DEFAULT_RIGHT_PANEL_PANE_ID,
      "right",
    );
    // Same-direction split on pane:0 inserts directly into the horizontal split with [25, 25, 50].
    const second = splitPaneInLayout(first, DEFAULT_RIGHT_PANEL_PANE_ID, "right");
    expect(second.layout?.type).toBe("split");
    if (second.layout?.type !== "split") return expect.unreachable();
    expect(second.layout.direction).toBe("horizontal");
    expect(second.layout.children).toHaveLength(3);
    expect(second.layout.sizes).toEqual([25, 25, 50]);

    // Orthogonal split on pane:1 wraps pane:1 inside a nested vertical split.
    const third = splitPaneInLayout(second, "pane:1", "bottom");
    expect(third.layout?.type).toBe("split");
    if (third.layout?.type !== "split") return expect.unreachable();
    expect(third.layout.children[2]?.type).toBe("split");
    if (third.layout.children[2]?.type !== "split") return expect.unreachable();
    expect(third.layout.children[2].direction).toBe("vertical");
    expect(third.layout.children[2].sizes).toEqual([50, 50]);
  });

  it("rejects dropping all tabs of a pane onto its own edge and supports leading edges", () => {
    const fileA = fileSurface("a.ts");
    const fileB = fileSurface("b.ts");
    const initial: RightPanelLayoutSlice = {
      isOpen: true,
      surfaces: [fileA, fileB],
      activeSurfaceId: fileA.id,
    };

    // Dropping every tab in pane:0 onto pane:0's own edge is a no-op.
    expect(
      splitSurfacesToEdgeInLayout(
        initial,
        [fileA.id, fileB.id],
        DEFAULT_RIGHT_PANEL_PANE_ID,
        "left",
      ),
    ).toBe(initial);

    // Dropping one tab onto the leading ("left") edge places the new pane first.
    const leftSplit = splitSurfacesToEdgeInLayout(
      initial,
      [fileB.id],
      DEFAULT_RIGHT_PANEL_PANE_ID,
      "left",
    );
    expect(leftSplit.layout?.type).toBe("split");
    if (leftSplit.layout?.type !== "split") return expect.unreachable();
    expect(leftSplit.layout.children.map((child) => child.id)).toEqual([
      "pane:1",
      DEFAULT_RIGHT_PANEL_PANE_ID,
    ]);
    expect(leftSplit.focusedPaneId).toBe("pane:1");
  });

  it("moves tabs across panes, converts launcher panes, promotes previews, and syncs flat order on collapse", () => {
    const fileA = fileSurface("a.ts");
    const fileB = fileSurface("b.ts", "preview");
    const diff = diffSurface();

    // Create a launcher split from a single tab, then move a second tab into the launcher.
    const withLauncher = splitPaneInLayout(
      { isOpen: true, surfaces: [fileA], activeSurfaceId: fileA.id },
      DEFAULT_RIGHT_PANEL_PANE_ID,
      "right",
    );
    const withThree = normalizeRightPanelLayoutState(
      {
        ...withLauncher,
        surfaces: [fileA, fileB, diff],
        activeSurfaceId: fileA.id,
      },
      { preferredTargetPaneId: DEFAULT_RIGHT_PANEL_PANE_ID, focusSurfaceId: fileA.id },
    );

    // Move preview fileB into launcher pane:1 -> clears launcher kind and promotes preview.
    const moved = moveSurfacesToPaneInLayout(withThree, [fileB.id], "pane:1");
    const resolvedMoved = resolveRightPanelLayout(moved);
    expect(resolvedMoved.panes).toEqual([
      {
        type: "pane",
        id: DEFAULT_RIGHT_PANEL_PANE_ID,
        surfaceIds: [fileA.id, diff.id],
        activeSurfaceId: fileA.id,
      },
      {
        type: "pane",
        id: "pane:1",
        surfaceIds: [fileB.id],
        activeSurfaceId: fileB.id,
      },
    ]);
    expect(moved.surfaces.find((surface) => surface.id === fileB.id)).not.toHaveProperty("tabMode");

    // Moving fileB back before fileA empties pane:1, collapses layout to flat, and preserves tab order.
    const collapsed = moveSurfacesToPaneInLayout(
      moved,
      [fileB.id],
      DEFAULT_RIGHT_PANEL_PANE_ID,
      fileA.id,
      "before",
    );
    expect(collapsed.layout).toBeUndefined();
    expect(collapsed.focusedPaneId).toBeUndefined();
    expect(collapsed.surfaces.map((surface) => surface.id)).toEqual([fileB.id, fileA.id, diff.id]);
    expect(collapsed.activeSurfaceId).toBe(fileB.id);
  });

  it("resizes splits, computes recursive subtree min sizes, closes empty panes, and cycles focus", () => {
    const fileA = fileSurface("a.ts");
    const fileB = fileSurface("b.ts");
    const fileC = fileSurface("c.ts");

    const split1 = splitPaneInLayout(
      { isOpen: true, surfaces: [fileA, fileB, fileC], activeSurfaceId: fileB.id },
      DEFAULT_RIGHT_PANEL_PANE_ID,
      "right",
    );
    const split2 = splitPaneInLayout(split1, "pane:1", "bottom");
    if (!split2.layout || split2.layout.type !== "split") return expect.unreachable();

    // Horizontal min size = 2 columns + 1 divider; vertical min size = max(1 row, 2 rows + 1 divider).
    expect(computeSubtreeMinSizePx(split2.layout, "horizontal")).toBe(
      RIGHT_PANEL_MIN_PANE_PX * 2 + RIGHT_PANEL_SPLIT_DIVIDER_PX,
    );
    expect(computeSubtreeMinSizePx(split2.layout, "vertical")).toBe(
      RIGHT_PANEL_MIN_PANE_PX * 2 + RIGHT_PANEL_SPLIT_DIVIDER_PX,
    );

    const resized = resizeSplitInLayout(split2.layout, split2.layout.id, [30, 70]);
    expect(resized.type).toBe("split");
    if (resized.type !== "split") return expect.unreachable();
    expect(resized.sizes).toEqual([30, 70]);
    // Referential equality on identical resize.
    expect(resizeSplitInLayout(resized, resized.id, [30, 70])).toBe(resized);

    // Focus cycling wraps around all 3 panes.
    expect(nextFocusedPaneId(resized, DEFAULT_RIGHT_PANEL_PANE_ID, 1)).toBe("pane:1");
    expect(nextFocusedPaneId(resized, "pane:1", 1)).toBe("pane:2");
    expect(nextFocusedPaneId(resized, "pane:2", 1)).toBe(DEFAULT_RIGHT_PANEL_PANE_ID);
    expect(nextFocusedPaneId(resized, DEFAULT_RIGHT_PANEL_PANE_ID, -1)).toBe("pane:2");

    // closeEmptyPaneInLayout refuses non-empty panes, removes empty launcher panes.
    expect(closeEmptyPaneInLayout(split2, "pane:1")).toBe(split2);
    const closedLauncher = closeEmptyPaneInLayout(split2, "pane:2");
    expect(closedLauncher.layout?.type).toBe("split");
    expect(closedLauncher.focusedPaneId).toBe(DEFAULT_RIGHT_PANEL_PANE_ID);
  });

  it("replaces surface IDs in-place and preserves referential equality when normalized state is unchanged", () => {
    const files = filesSurface();
    const fileA = fileSurface("a.ts");
    const fileB = fileSurface("b.ts");
    const split = splitPaneInLayout(
      { isOpen: true, surfaces: [files, fileA, fileB], activeSurfaceId: fileB.id },
      DEFAULT_RIGHT_PANEL_PANE_ID,
      "right",
    );
    expect(normalizeRightPanelLayoutState(split)).toBe(split);

    const replacedLayout = replaceSurfaceIdInLayout(split.layout, files.id, "file:src/index.ts");
    expect(replacedLayout).toBeDefined();
    const panes = resolveRightPanelLayout({ ...split, layout: replacedLayout! }).panes;
    expect(panes[0]?.surfaceIds).toEqual(["file:src/index.ts", fileA.id]);
  });

  it("sanitizes persisted layouts by dropping orphans/duplicates, applying renames, and collapsing single panes", () => {
    const fileA = fileSurface("a.ts");
    const sideThread: RightPanelSurface = {
      id: "thread:side-1",
      kind: "thread",
      threadId: "side-1" as never,
    };
    const baseState: RightPanelLayoutSlice = {
      isOpen: true,
      surfaces: [fileA, sideThread],
      activeSurfaceId: fileA.id,
    };
    const renameMap = new Map<unknown, string>([["side-chat:side-1", "thread:side-1"]]);

    const corrupted: unknown = {
      type: "split",
      id: "split:0",
      direction: "horizontal",
      sizes: [-5, 200, Number.NaN],
      children: [
        {
          type: "pane",
          id: "pane:0",
          surfaceIds: ["file:a.ts", "missing:1", "file:a.ts"],
          activeSurfaceId: "missing:1",
        },
        {
          type: "pane",
          id: "pane:1",
          surfaceIds: ["side-chat:side-1", "file:a.ts"], // duplicate surface id dropped
          activeSurfaceId: "side-chat:side-1",
        },
        {
          type: "pane",
          id: "pane:0", // duplicate pane id dropped
          surfaceIds: ["file:a.ts"],
          activeSurfaceId: "file:a.ts",
        },
        {
          type: "pane",
          id: "pane:empty",
          surfaceIds: ["missing:2"],
          activeSurfaceId: "missing:2",
        },
      ],
    };

    const sanitizedState = sanitizePersistedRightPanelLayout(
      baseState,
      corrupted,
      "pane:0",
      renameMap,
    );
    const sanitized = sanitizedState.layout;
    expect(sanitized).toBeDefined();
    if (!sanitized || sanitized.type !== "split") return expect.unreachable();
    expect(sanitized.children).toHaveLength(2);
    expect(sanitized.sizes[0]! + sanitized.sizes[1]!).toBeCloseTo(100, 5);
    const [left, right] = sanitized.children as [
      Extract<RightPanelLayoutNode, { type: "pane" }>,
      Extract<RightPanelLayoutNode, { type: "pane" }>,
    ];
    expect(left.id).toBe("pane:0");
    expect(left.surfaceIds).toEqual(["file:a.ts"]);
    expect(left.activeSurfaceId).toBe("file:a.ts");
    expect(right.id).not.toBe("pane:0");
    expect(right.surfaceIds).toEqual(["thread:side-1"]);
    expect(right.activeSurfaceId).toBe("thread:side-1");

    // Collapses to undefined when only a single pane survives.
    const collapsed = sanitizePersistedRightPanelLayout(
      { isOpen: true, surfaces: [fileA], activeSurfaceId: fileA.id },
      {
        type: "split",
        id: "split:0",
        direction: "horizontal",
        sizes: [50, 50],
        children: [
          { type: "pane", id: "pane:0", surfaceIds: ["file:a.ts"], activeSurfaceId: "file:a.ts" },
          { type: "pane", id: "pane:1", surfaceIds: ["missing:1"], activeSurfaceId: null },
        ],
      },
      "pane:0",
    );
    expect(collapsed.layout).toBeUndefined();
  });
});
