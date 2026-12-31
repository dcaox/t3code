import type { RightPanelSurface } from "./rightPanelStore";

function isPreviewFile(
  surface: RightPanelSurface,
): surface is Extract<RightPanelSurface, { kind: "file" }> & { tabMode: "preview" } {
  return (
    surface.kind === "file" && surface.tabMode === "preview" && surface.attachment === undefined
  );
}

export type RightPanelSplitDirection = "horizontal" | "vertical";
export type RightPanelSplitEdge = "left" | "right" | "top" | "bottom";

export interface RightPanelPaneNode {
  readonly type: "pane";
  readonly id: string;
  readonly surfaceIds: readonly string[];
  readonly activeSurfaceId: string | null;
  /** An explicitly created split pane waiting for the user to choose a surface. */
  readonly kind?: "launcher";
}

export interface RightPanelSplitNode {
  readonly type: "split";
  readonly id: string;
  readonly direction: RightPanelSplitDirection;
  readonly sizes: readonly number[];
  readonly children: readonly RightPanelLayoutNode[];
}

export type RightPanelLayoutNode = RightPanelPaneNode | RightPanelSplitNode;

export interface RightPanelLayoutSlice {
  readonly isOpen: boolean;
  readonly surfaces: RightPanelSurface[];
  readonly activeSurfaceId: string | null;
  readonly layout?: RightPanelLayoutNode;
  readonly focusedPaneId?: string;
}

export interface ResolvedRightPanelLayout {
  readonly root: RightPanelLayoutNode;
  readonly focusedPaneId: string;
  readonly panes: readonly RightPanelPaneNode[];
  readonly isSplit: boolean;
}

export const DEFAULT_RIGHT_PANEL_PANE_ID = "pane:0";
export const RIGHT_PANEL_MIN_PANE_PX = 180;
export const RIGHT_PANEL_SPLIT_DIVIDER_PX = 1;

function splitDirectionForEdge(edge: RightPanelSplitEdge): RightPanelSplitDirection {
  return edge === "left" || edge === "right" ? "horizontal" : "vertical";
}

function isLeadingEdge(edge: RightPanelSplitEdge): boolean {
  return edge === "left" || edge === "top";
}

export function listLayoutPanes(root: RightPanelLayoutNode): RightPanelPaneNode[] {
  if (root.type === "pane") return [root];
  const panes: RightPanelPaneNode[] = [];
  for (const child of root.children) {
    panes.push(...listLayoutPanes(child));
  }
  return panes;
}

export function findLayoutPane(
  root: RightPanelLayoutNode,
  paneId: string,
): RightPanelPaneNode | null {
  if (root.type === "pane") return root.id === paneId ? root : null;
  for (const child of root.children) {
    const found = findLayoutPane(child, paneId);
    if (found) return found;
  }
  return null;
}

export function findPaneContainingSurface(
  root: RightPanelLayoutNode,
  surfaceId: string,
): RightPanelPaneNode | null {
  if (root.type === "pane") return root.surfaceIds.includes(surfaceId) ? root : null;
  for (const child of root.children) {
    const found = findPaneContainingSurface(child, surfaceId);
    if (found) return found;
  }
  return null;
}

export function resolveRightPanelLayout(state: RightPanelLayoutSlice): ResolvedRightPanelLayout {
  if (!state.layout) {
    const singlePane: RightPanelPaneNode = {
      type: "pane",
      id: DEFAULT_RIGHT_PANEL_PANE_ID,
      surfaceIds: state.surfaces.map((surface) => surface.id),
      activeSurfaceId: state.activeSurfaceId,
    };
    return {
      root: singlePane,
      focusedPaneId: singlePane.id,
      panes: [singlePane],
      isSplit: false,
    };
  }
  const panes = listLayoutPanes(state.layout);
  const focusedPaneId =
    state.focusedPaneId && panes.some((pane) => pane.id === state.focusedPaneId)
      ? state.focusedPaneId
      : (panes[0]?.id ?? DEFAULT_RIGHT_PANEL_PANE_ID);
  return {
    root: state.layout,
    focusedPaneId,
    panes,
    isSplit: state.layout.type === "split",
  };
}

export function visibleSurfaceIdsOfLayout(state: RightPanelLayoutSlice): string[] {
  if (!state.isOpen) return [];
  const { panes } = resolveRightPanelLayout(state);
  const ids: string[] = [];
  for (const pane of panes) {
    if (pane.activeSurfaceId !== null && !ids.includes(pane.activeSurfaceId)) {
      ids.push(pane.activeSurfaceId);
    }
  }
  return ids;
}

export function nextFocusedPaneId(
  root: RightPanelLayoutNode,
  focusedPaneId: string,
  delta: 1 | -1,
): string | null {
  const panes = listLayoutPanes(root);
  if (panes.length < 2) return panes[0]?.id ?? null;
  const currentIndex = panes.findIndex((pane) => pane.id === focusedPaneId);
  const baseIndex = currentIndex < 0 ? 0 : currentIndex;
  const nextIndex = (baseIndex + delta + panes.length) % panes.length;
  return panes[nextIndex]?.id ?? null;
}

export function computeSubtreeMinSizePx(
  node: RightPanelLayoutNode,
  direction: RightPanelSplitDirection,
  minPanePx = RIGHT_PANEL_MIN_PANE_PX,
  dividerPx = RIGHT_PANEL_SPLIT_DIVIDER_PX,
): number {
  if (node.type === "pane") return minPanePx;
  if (node.direction === direction) {
    let total = Math.max(0, node.children.length - 1) * dividerPx;
    for (const child of node.children) {
      total += computeSubtreeMinSizePx(child, direction, minPanePx, dividerPx);
    }
    return total;
  }
  let maximum = minPanePx;
  for (const child of node.children) {
    maximum = Math.max(maximum, computeSubtreeMinSizePx(child, direction, minPanePx, dividerPx));
  }
  return maximum;
}

function collectNodeIds(node: RightPanelLayoutNode, ids: Set<string>): void {
  ids.add(node.id);
  if (node.type === "split") {
    for (const child of node.children) {
      collectNodeIds(child, ids);
    }
  }
}

function nextNodeId(root: RightPanelLayoutNode | undefined, prefix: "pane" | "split"): string {
  const existing = new Set<string>();
  if (root) collectNodeIds(root, existing);
  let index = prefix === "pane" ? 1 : 0;
  while (existing.has(`${prefix}:${index}`)) {
    index += 1;
  }
  return `${prefix}:${index}`;
}

export function normalizeSplitSizes(sizes: readonly number[], count: number): number[] {
  if (count <= 0) return [];
  const equal = 100 / count;
  if (sizes.length !== count) {
    return Array.from({ length: count }, () => equal);
  }
  const positive = sizes.map((value) =>
    typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0,
  );
  const sum = positive.reduce((total, value) => total + value, 0);
  if (sum <= 0) {
    return Array.from({ length: count }, () => equal);
  }
  return positive.map((value) => (value / sum) * 100);
}

function sizesEqual(left: readonly number[], right: readonly number[]): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (Math.abs((left[index] ?? 0) - (right[index] ?? 0)) > 1e-6) return false;
  }
  return true;
}

function stringArraysEqual(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

function stripPreviewTabMode(
  surfaces: RightPanelSurface[],
  surfaceIds: ReadonlySet<string>,
): RightPanelSurface[] {
  let changed = false;
  const next = surfaces.map((surface) => {
    if (!surfaceIds.has(surface.id) || !isPreviewFile(surface)) return surface;
    changed = true;
    const { tabMode: _tabMode, ...kept } = surface;
    return kept;
  });
  return changed ? next : surfaces;
}

function orderSurfacesByIds(
  surfaces: RightPanelSurface[],
  orderedIds: readonly string[],
): RightPanelSurface[] {
  if (orderedIds.length !== surfaces.length) return surfaces;
  const byId = new Map<string, RightPanelSurface>(surfaces.map((surface) => [surface.id, surface]));
  const ordered: RightPanelSurface[] = [];
  let changed = false;
  for (let index = 0; index < orderedIds.length; index += 1) {
    const id = orderedIds[index]!;
    const surface = byId.get(id);
    if (!surface) return surfaces;
    if (surfaces[index] !== surface) changed = true;
    ordered.push(surface);
  }
  return changed ? ordered : surfaces;
}

function mapLayout(
  node: RightPanelLayoutNode,
  mapper: (pane: RightPanelPaneNode) => RightPanelPaneNode,
): RightPanelLayoutNode {
  if (node.type === "pane") return mapper(node);
  let changed = false;
  const children = node.children.map((child) => {
    const nextChild = mapLayout(child, mapper);
    if (nextChild !== child) changed = true;
    return nextChild;
  });
  return changed ? { ...node, children } : node;
}

function pickPaneFallbackActiveId(
  previousSurfaceIds: readonly string[],
  nextSurfaceIds: readonly string[],
  previousActiveId: string | null,
): string | null {
  if (nextSurfaceIds.length === 0) return null;
  if (previousActiveId !== null && nextSurfaceIds.includes(previousActiveId)) {
    return previousActiveId;
  }
  if (previousActiveId !== null) {
    const previousIndex = previousSurfaceIds.indexOf(previousActiveId);
    if (previousIndex >= 0) {
      const surviving = new Set(nextSurfaceIds);
      const beforeCount = previousSurfaceIds
        .slice(0, previousIndex)
        .filter((id) => surviving.has(id)).length;
      return nextSurfaceIds[Math.min(beforeCount, nextSurfaceIds.length - 1)] ?? null;
    }
  }
  return nextSurfaceIds[0] ?? null;
}

function pruneLayoutNode(
  node: RightPanelLayoutNode,
  validIds: ReadonlySet<string>,
  seenIds: Set<string>,
): RightPanelLayoutNode | null {
  if (node.type === "pane") {
    const nextIds: string[] = [];
    for (const id of node.surfaceIds) {
      if (!validIds.has(id) || seenIds.has(id)) continue;
      seenIds.add(id);
      nextIds.push(id);
    }
    const isLauncher = node.kind === "launcher" && nextIds.length === 0;
    if (nextIds.length === 0 && !isLauncher) {
      return null;
    }
    const nextActiveId = isLauncher
      ? null
      : pickPaneFallbackActiveId(node.surfaceIds, nextIds, node.activeSurfaceId);
    const sameIds = stringArraysEqual(node.surfaceIds, nextIds);
    const sameKind = isLauncher ? node.kind === "launcher" : node.kind === undefined;
    if (sameIds && sameKind && node.activeSurfaceId === nextActiveId) {
      return node;
    }
    return {
      type: "pane",
      id: node.id,
      surfaceIds: sameIds ? node.surfaceIds : nextIds,
      activeSurfaceId: nextActiveId,
      ...(isLauncher ? { kind: "launcher" as const } : {}),
    };
  }

  const nextChildren: RightPanelLayoutNode[] = [];
  const nextSizes: number[] = [];
  let changed = false;
  for (let index = 0; index < node.children.length; index += 1) {
    const child = node.children[index]!;
    const pruned = pruneLayoutNode(child, validIds, seenIds);
    if (pruned === null) {
      changed = true;
      continue;
    }
    if (pruned !== child) changed = true;
    nextChildren.push(pruned);
    nextSizes.push(node.sizes[index] ?? 100 / node.children.length);
  }
  if (nextChildren.length === 0) return null;
  if (nextChildren.length === 1) return nextChildren[0]!;
  const normalizedSizes = normalizeSplitSizes(nextSizes, nextChildren.length);
  const sameSizes = sizesEqual(node.sizes, normalizedSizes);
  if (!changed && sameSizes) return node;
  return {
    ...node,
    children: nextChildren,
    sizes: sameSizes ? node.sizes : normalizedSizes,
  };
}

export type WithRightPanelLayout<T extends RightPanelLayoutSlice> = T & {
  readonly layout?: RightPanelLayoutNode;
  readonly focusedPaneId?: string;
};

export function normalizeRightPanelLayoutState<T extends RightPanelLayoutSlice>(
  state: T,
  options: {
    readonly preferredTargetPaneId?: string | undefined;
    readonly focusSurfaceId?: string | null | undefined;
    readonly preserveFocusedLauncher?: boolean | undefined;
  } = {},
): WithRightPanelLayout<T> {
  if (!state.layout) {
    if (state.focusedPaneId === undefined) return state;
    const { focusedPaneId: _unused, ...rest } = state;
    return rest as T;
  }

  const validIds = new Set(state.surfaces.map((surface) => surface.id));
  const seenIds = new Set<string>();
  let root = pruneLayoutNode(state.layout, validIds, seenIds);

  const missingIds = state.surfaces.map((surface) => surface.id).filter((id) => !seenIds.has(id));

  if (root === null) {
    const { layout: _layout, focusedPaneId: _focused, ...rest } = state;
    return rest as T;
  }

  if (missingIds.length > 0) {
    const panes = listLayoutPanes(root);
    const targetPaneId =
      (options.preferredTargetPaneId &&
      panes.some((pane) => pane.id === options.preferredTargetPaneId)
        ? options.preferredTargetPaneId
        : undefined) ??
      (state.focusedPaneId && panes.some((pane) => pane.id === state.focusedPaneId)
        ? state.focusedPaneId
        : undefined) ??
      panes[0]?.id;

    if (targetPaneId) {
      root = mapLayout(root, (pane) => {
        if (pane.id !== targetPaneId) return pane;
        const surfaceIds = [...pane.surfaceIds, ...missingIds];
        const nextActiveId =
          options.focusSurfaceId && surfaceIds.includes(options.focusSurfaceId)
            ? options.focusSurfaceId
            : state.activeSurfaceId && surfaceIds.includes(state.activeSurfaceId)
              ? state.activeSurfaceId
              : (pane.activeSurfaceId ?? missingIds.at(-1) ?? null);
        return {
          type: "pane",
          id: pane.id,
          surfaceIds,
          activeSurfaceId: nextActiveId,
        };
      });
    }
  }

  const panes = listLayoutPanes(root);
  if (panes.length <= 1) {
    const onlyPane = panes[0];
    const nextSurfaces = onlyPane
      ? orderSurfacesByIds(state.surfaces, onlyPane.surfaceIds)
      : state.surfaces;
    const nextActiveSurfaceId = onlyPane
      ? onlyPane.activeSurfaceId
      : (state.surfaces[0]?.id ?? null);
    const { layout: _layout, focusedPaneId: _focused, ...rest } = state;
    return {
      ...rest,
      surfaces: nextSurfaces,
      activeSurfaceId: nextActiveSurfaceId,
      isOpen: nextSurfaces.length > 0 && state.isOpen,
    } as T;
  }

  let nextFocusedPaneId =
    state.focusedPaneId && panes.some((pane) => pane.id === state.focusedPaneId)
      ? state.focusedPaneId
      : panes[0]!.id;

  const focusedSurfaceTarget =
    options.focusSurfaceId !== undefined
      ? options.focusSurfaceId
      : options.preserveFocusedLauncher
        ? null
        : state.activeSurfaceId;

  if (focusedSurfaceTarget !== null) {
    const owningPane = findPaneContainingSurface(root, focusedSurfaceTarget);
    if (owningPane) {
      nextFocusedPaneId = owningPane.id;
      if (owningPane.activeSurfaceId !== focusedSurfaceTarget) {
        root = mapLayout(root, (pane) =>
          pane.id === owningPane.id ? { ...pane, activeSurfaceId: focusedSurfaceTarget } : pane,
        );
      }
    }
  }

  const focusedPane = findLayoutPane(root, nextFocusedPaneId) ?? listLayoutPanes(root)[0]!;
  nextFocusedPaneId = focusedPane.id;
  const nextActiveSurfaceId = focusedPane.activeSurfaceId;

  if (
    root === state.layout &&
    nextFocusedPaneId === state.focusedPaneId &&
    nextActiveSurfaceId === state.activeSurfaceId
  ) {
    return state;
  }

  return {
    ...state,
    layout: root,
    focusedPaneId: nextFocusedPaneId,
    activeSurfaceId: nextActiveSurfaceId,
  };
}

function insertSiblingBesidePane(
  node: RightPanelLayoutNode,
  targetPaneId: string,
  newPane: RightPanelPaneNode,
  edge: RightPanelSplitEdge,
  splitIdFactory: () => string,
): RightPanelLayoutNode {
  const direction = splitDirectionForEdge(edge);
  const leading = isLeadingEdge(edge);

  if (node.type === "pane") {
    if (node.id !== targetPaneId) return node;
    return {
      type: "split",
      id: splitIdFactory(),
      direction,
      sizes: [50, 50],
      children: leading ? [newPane, node] : [node, newPane],
    };
  }

  if (node.direction === direction) {
    const directIndex = node.children.findIndex(
      (child) => child.type === "pane" && child.id === targetPaneId,
    );
    if (directIndex >= 0) {
      const targetSize = node.sizes[directIndex] ?? 100 / node.children.length;
      const half = targetSize / 2;
      const children = [...node.children];
      const sizes = [...node.sizes];
      const insertIndex = leading ? directIndex : directIndex + 1;
      sizes[directIndex] = half;
      children.splice(insertIndex, 0, newPane);
      sizes.splice(insertIndex, 0, half);
      return {
        ...node,
        children,
        sizes: normalizeSplitSizes(sizes, children.length),
      };
    }
  }

  let changed = false;
  const children = node.children.map((child) => {
    const nextChild = insertSiblingBesidePane(child, targetPaneId, newPane, edge, splitIdFactory);
    if (nextChild !== child) changed = true;
    return nextChild;
  });
  return changed ? { ...node, children } : node;
}

export function splitPaneInLayout<T extends RightPanelLayoutSlice>(
  state: T,
  paneId: string,
  edge: RightPanelSplitEdge,
): WithRightPanelLayout<T> {
  const resolved = resolveRightPanelLayout(state);
  const sourcePane = findLayoutPane(resolved.root, paneId);
  if (!sourcePane) return state;

  // Do not split an already empty launcher pane.
  if (sourcePane.surfaceIds.length === 0) return state;

  const newPaneId = nextNodeId(resolved.root, "pane");
  const createSplitId = () => nextNodeId(resolved.root, "split");

  if (sourcePane.surfaceIds.length === 1) {
    const launcherPane: RightPanelPaneNode = {
      type: "pane",
      id: newPaneId,
      surfaceIds: [],
      activeSurfaceId: null,
      kind: "launcher",
    };
    const nextRoot = insertSiblingBesidePane(
      resolved.root,
      sourcePane.id,
      launcherPane,
      edge,
      createSplitId,
    );
    return normalizeRightPanelLayoutState(
      {
        ...state,
        isOpen: true,
        layout: nextRoot,
        focusedPaneId: launcherPane.id,
        activeSurfaceId: null,
      },
      { preserveFocusedLauncher: true },
    );
  }

  const movingSurfaceId =
    sourcePane.activeSurfaceId && sourcePane.surfaceIds.includes(sourcePane.activeSurfaceId)
      ? sourcePane.activeSurfaceId
      : sourcePane.surfaceIds.at(-1)!;
  return splitSurfacesToEdgeInLayout(state, [movingSurfaceId], sourcePane.id, edge);
}

export function splitSurfacesToEdgeInLayout<T extends RightPanelLayoutSlice>(
  state: T,
  surfaceIds: readonly string[],
  targetPaneId: string,
  edge: RightPanelSplitEdge,
): WithRightPanelLayout<T> {
  const resolved = resolveRightPanelLayout(state);
  const targetPane = findLayoutPane(resolved.root, targetPaneId);
  if (!targetPane) return state;

  const validSurfaceIds = new Set<string>(state.surfaces.map((surface) => surface.id));
  const movingIds = [...new Set(surfaceIds)].filter((id) => validSurfaceIds.has(id));
  if (movingIds.length === 0) return state;
  const movingSet = new Set(movingIds);

  // Moving every tab of a pane onto its own edge would leave the source empty and be a no-op.
  if (targetPane.surfaceIds.length > 0 && targetPane.surfaceIds.every((id) => movingSet.has(id))) {
    return state;
  }

  // Strip moving IDs from every source pane before inserting the new sibling pane.
  const strippedRoot = mapLayout(resolved.root, (pane) => {
    const remaining = pane.surfaceIds.filter((id) => !movingSet.has(id));
    if (remaining.length === pane.surfaceIds.length) return pane;
    return {
      type: "pane",
      id: pane.id,
      surfaceIds: remaining,
      activeSurfaceId: pickPaneFallbackActiveId(pane.surfaceIds, remaining, pane.activeSurfaceId),
      ...(pane.kind === "launcher" && remaining.length === 0 ? { kind: "launcher" as const } : {}),
    };
  });

  const newPaneId = nextNodeId(strippedRoot, "pane");
  const primaryActiveId =
    state.activeSurfaceId && movingSet.has(state.activeSurfaceId)
      ? state.activeSurfaceId
      : movingIds[0]!;
  const newPane: RightPanelPaneNode = {
    type: "pane",
    id: newPaneId,
    surfaceIds: movingIds,
    activeSurfaceId: primaryActiveId,
  };

  const nextRoot = insertSiblingBesidePane(strippedRoot, targetPane.id, newPane, edge, () =>
    nextNodeId(strippedRoot, "split"),
  );
  const nextSurfaces = stripPreviewTabMode(state.surfaces, movingSet);

  return normalizeRightPanelLayoutState(
    {
      ...state,
      isOpen: true,
      surfaces: nextSurfaces,
      layout: nextRoot,
      focusedPaneId: newPaneId,
      activeSurfaceId: primaryActiveId,
    },
    { focusSurfaceId: primaryActiveId },
  );
}

export function moveSurfacesToPaneInLayout<T extends RightPanelLayoutSlice>(
  state: T,
  surfaceIds: readonly string[],
  targetPaneId: string,
  targetSurfaceId?: string,
  placement?: "before" | "after",
): WithRightPanelLayout<T> {
  const resolved = resolveRightPanelLayout(state);
  const targetPane = findLayoutPane(resolved.root, targetPaneId);
  if (!targetPane) return state;

  const validSurfaceIds = new Set<string>(state.surfaces.map((surface) => surface.id));
  const movingIds = [...new Set(surfaceIds)].filter((id) => validSurfaceIds.has(id));
  if (movingIds.length === 0) return state;
  const movingSet = new Set(movingIds);
  if (targetSurfaceId && movingSet.has(targetSurfaceId)) return state;

  const samePaneOnly =
    movingIds.every((id) => targetPane.surfaceIds.includes(id)) &&
    resolved.panes.every(
      (pane) => pane.id === targetPaneId || pane.surfaceIds.every((id) => !movingSet.has(id)),
    );

  // Preserve source order within the pane when reordering.
  const orderedMovingIds = samePaneOnly
    ? targetPane.surfaceIds.filter((id) => movingSet.has(id))
    : movingIds;

  const firstIndexInTarget = targetPane.surfaceIds.findIndex((id) => movingSet.has(id));
  const targetIndexInTarget = targetSurfaceId ? targetPane.surfaceIds.indexOf(targetSurfaceId) : -1;
  if (targetSurfaceId && targetIndexInTarget < 0) return state;

  const remainingInTarget = targetPane.surfaceIds.filter((id) => !movingSet.has(id));
  let insertIndex = remainingInTarget.length;
  if (targetSurfaceId) {
    const baseIndex = remainingInTarget.indexOf(targetSurfaceId);
    if (baseIndex >= 0) {
      const insertAfter =
        placement === "after"
          ? true
          : placement === "before"
            ? false
            : firstIndexInTarget >= 0 && firstIndexInTarget < targetIndexInTarget;
      insertIndex = baseIndex + Number(insertAfter);
    }
  }

  const nextTargetIds = [...remainingInTarget];
  nextTargetIds.splice(insertIndex, 0, ...orderedMovingIds);

  if (samePaneOnly && stringArraysEqual(targetPane.surfaceIds, nextTargetIds)) {
    return state;
  }

  const primaryMovedId =
    state.activeSurfaceId && movingSet.has(state.activeSurfaceId)
      ? state.activeSurfaceId
      : orderedMovingIds[0]!;

  // If single-pane layout and staying in that pane, update flat surfaces directly without creating a split.
  if (!state.layout && samePaneOnly) {
    const nextSurfaces = orderSurfacesByIds(
      stripPreviewTabMode(state.surfaces, movingSet),
      nextTargetIds,
    );
    return {
      ...state,
      surfaces: nextSurfaces,
    };
  }

  const nextRoot = mapLayout(resolved.root, (pane) => {
    if (pane.id === targetPaneId) {
      return {
        type: "pane",
        id: pane.id,
        surfaceIds: nextTargetIds,
        activeSurfaceId: samePaneOnly ? (pane.activeSurfaceId ?? primaryMovedId) : primaryMovedId,
      };
    }
    const remaining = pane.surfaceIds.filter((id) => !movingSet.has(id));
    if (remaining.length === pane.surfaceIds.length) return pane;
    return {
      type: "pane",
      id: pane.id,
      surfaceIds: remaining,
      activeSurfaceId: pickPaneFallbackActiveId(pane.surfaceIds, remaining, pane.activeSurfaceId),
      ...(pane.kind === "launcher" && remaining.length === 0 ? { kind: "launcher" as const } : {}),
    };
  });

  const nextSurfaces = stripPreviewTabMode(state.surfaces, movingSet);
  const nextActiveId = samePaneOnly ? targetPane.activeSurfaceId : primaryMovedId;

  return normalizeRightPanelLayoutState(
    {
      ...state,
      surfaces: nextSurfaces,
      layout: nextRoot,
      focusedPaneId: targetPaneId,
      activeSurfaceId: nextActiveId,
    },
    samePaneOnly ? {} : { focusSurfaceId: primaryMovedId },
  );
}

export function resizeSplitInLayout(
  root: RightPanelLayoutNode,
  splitId: string,
  sizes: readonly number[],
): RightPanelLayoutNode {
  if (root.type === "pane") return root;
  if (root.id === splitId) {
    const normalized = normalizeSplitSizes(sizes, root.children.length);
    if (sizesEqual(root.sizes, normalized)) return root;
    return { ...root, sizes: normalized };
  }
  let changed = false;
  const children = root.children.map((child) => {
    const nextChild = resizeSplitInLayout(child, splitId, sizes);
    if (nextChild !== child) changed = true;
    return nextChild;
  });
  return changed ? { ...root, children } : root;
}

function removePaneNode(node: RightPanelLayoutNode, paneId: string): RightPanelLayoutNode | null {
  if (node.type === "pane") return node.id === paneId ? null : node;
  const nextChildren: RightPanelLayoutNode[] = [];
  const nextSizes: number[] = [];
  let changed = false;
  for (let index = 0; index < node.children.length; index += 1) {
    const child = node.children[index]!;
    const kept = removePaneNode(child, paneId);
    if (kept === null) {
      changed = true;
      continue;
    }
    if (kept !== child) changed = true;
    nextChildren.push(kept);
    nextSizes.push(node.sizes[index] ?? 100 / node.children.length);
  }
  if (nextChildren.length === 0) return null;
  if (nextChildren.length === 1) return nextChildren[0]!;
  if (!changed) return node;
  return {
    ...node,
    children: nextChildren,
    sizes: normalizeSplitSizes(nextSizes, nextChildren.length),
  };
}

/** Closes an empty launcher pane (non-empty panes should close their surfaces via closeSurfaces). */
export function closeEmptyPaneInLayout<T extends RightPanelLayoutSlice>(
  state: T,
  paneId: string,
): WithRightPanelLayout<T> {
  if (!state.layout) return state;
  const pane = findLayoutPane(state.layout, paneId);
  if (!pane || pane.surfaceIds.length > 0) return state;
  const nextRoot = removePaneNode(state.layout, paneId);
  if (nextRoot === null) {
    const { layout: _layout, focusedPaneId: _focused, ...rest } = state;
    return rest as T;
  }
  const remainingPanes = listLayoutPanes(nextRoot);
  const nextFocusedId =
    state.focusedPaneId === paneId
      ? (remainingPanes[0]?.id ?? DEFAULT_RIGHT_PANEL_PANE_ID)
      : state.focusedPaneId;
  return normalizeRightPanelLayoutState(
    {
      ...state,
      layout: nextRoot,
      ...(nextFocusedId !== undefined ? { focusedPaneId: nextFocusedId } : {}),
    },
    { preserveFocusedLauncher: true },
  );
}

/**
 * Replaces a surface id in-place inside its pane (e.g. preview file replacement or folder navigation)
 * without moving the tab to the end of the pane.
 */
export function replaceSurfaceIdInLayout(
  layout: RightPanelLayoutNode | undefined,
  oldId: string,
  newId: string,
): RightPanelLayoutNode | undefined {
  if (!layout || oldId === newId) return layout;
  return mapLayout(layout, (pane) => {
    const index = pane.surfaceIds.indexOf(oldId);
    if (index < 0) return pane;
    const surfaceIds = pane.surfaceIds.map((id) => (id === oldId ? newId : id));
    return {
      ...pane,
      surfaceIds,
      activeSurfaceId: pane.activeSurfaceId === oldId ? newId : pane.activeSurfaceId,
    };
  });
}

function sanitizeNode(
  raw: unknown,
  validIds: ReadonlySet<string>,
  renameMap: ReadonlyMap<unknown, string>,
  seenPaneIds: Set<string>,
  seenSplitIds: Set<string>,
  seenSurfaceIds: Set<string>,
): RightPanelLayoutNode | null {
  if (!raw || typeof raw !== "object") return null;
  const candidate = raw as Record<string, unknown>;
  if (candidate.type === "pane") {
    const rawId = typeof candidate.id === "string" && candidate.id.length > 0 ? candidate.id : null;
    if (!rawId || seenPaneIds.has(rawId)) return null;
    seenPaneIds.add(rawId);

    const rawSurfaceIds = Array.isArray(candidate.surfaceIds) ? candidate.surfaceIds : [];
    const surfaceIds: string[] = [];
    for (const rawSurfaceId of rawSurfaceIds) {
      if (typeof rawSurfaceId !== "string") continue;
      const mapped = rawSurfaceId.startsWith("side-chat:")
        ? `thread:${rawSurfaceId.slice("side-chat:".length)}`
        : (renameMap.get(rawSurfaceId) ?? rawSurfaceId);
      if (!validIds.has(mapped) || seenSurfaceIds.has(mapped)) continue;
      seenSurfaceIds.add(mapped);
      surfaceIds.push(mapped);
    }
    const isLauncher = candidate.kind === "launcher" && surfaceIds.length === 0;
    if (surfaceIds.length === 0 && !isLauncher) return null;

    const rawActive =
      typeof candidate.activeSurfaceId === "string"
        ? candidate.activeSurfaceId.startsWith("side-chat:")
          ? `thread:${candidate.activeSurfaceId.slice("side-chat:".length)}`
          : (renameMap.get(candidate.activeSurfaceId) ?? candidate.activeSurfaceId)
        : null;
    const activeSurfaceId = isLauncher
      ? null
      : rawActive && surfaceIds.includes(rawActive)
        ? rawActive
        : (surfaceIds[0] ?? null);

    return {
      type: "pane",
      id: rawId,
      surfaceIds,
      activeSurfaceId,
      ...(isLauncher ? { kind: "launcher" as const } : {}),
    };
  }

  if (candidate.type === "split") {
    const rawId = typeof candidate.id === "string" && candidate.id.length > 0 ? candidate.id : null;
    const direction =
      candidate.direction === "horizontal" || candidate.direction === "vertical"
        ? candidate.direction
        : null;
    if (!rawId || !direction || seenSplitIds.has(rawId) || !Array.isArray(candidate.children)) {
      return null;
    }
    seenSplitIds.add(rawId);

    const rawSizes = Array.isArray(candidate.sizes) ? candidate.sizes : [];
    const children: RightPanelLayoutNode[] = [];
    const keptSizes: number[] = [];
    for (let index = 0; index < candidate.children.length; index += 1) {
      const sanitized = sanitizeNode(
        candidate.children[index],
        validIds,
        renameMap,
        seenPaneIds,
        seenSplitIds,
        seenSurfaceIds,
      );
      if (!sanitized) continue;
      children.push(sanitized);
      const rawSize = rawSizes[index];
      keptSizes.push(
        typeof rawSize === "number" && Number.isFinite(rawSize) && rawSize > 0
          ? rawSize
          : 100 / candidate.children.length,
      );
    }
    if (children.length === 0) return null;
    if (children.length === 1) return children[0]!;
    return {
      type: "split",
      id: rawId,
      direction,
      sizes: normalizeSplitSizes(keptSizes, children.length),
      children,
    };
  }

  return null;
}

export function sanitizePersistedRightPanelLayout<T extends RightPanelLayoutSlice>(
  state: T,
  rawLayout: unknown,
  rawFocusedPaneId: unknown,
  renameMap: ReadonlyMap<unknown, string> = new Map(),
): WithRightPanelLayout<T> {
  const validIds = new Set(state.surfaces.map((surface) => surface.id));
  const sanitizedRoot = sanitizeNode(
    rawLayout,
    validIds,
    renameMap,
    new Set(),
    new Set(),
    new Set(),
  );
  if (!sanitizedRoot) {
    const { layout: _layout, focusedPaneId: _focused, ...rest } = state;
    return rest as T;
  }
  const focusedPaneId =
    typeof rawFocusedPaneId === "string" && findLayoutPane(sanitizedRoot, rawFocusedPaneId)
      ? rawFocusedPaneId
      : listLayoutPanes(sanitizedRoot)[0]?.id;

  return normalizeRightPanelLayoutState(
    {
      ...state,
      layout: sanitizedRoot,
      ...(focusedPaneId ? { focusedPaneId } : {}),
    },
    { preserveFocusedLauncher: true },
  );
}
