import { useGT } from "gt-react";
import { Fragment, useRef, useState, type ReactNode } from "react";

import { acquireBrowserPointerShield } from "~/browser/browserSurfaceStore";
import { useResizeDrag } from "~/hooks/useResizeDrag";
import { cn } from "~/lib/utils";
import {
  computeSubtreeMinSizePx,
  RIGHT_PANEL_MIN_PANE_PX,
  RIGHT_PANEL_SPLIT_DIVIDER_PX,
  type RightPanelLayoutNode,
  type RightPanelPaneNode,
  type RightPanelSplitDirection,
  type RightPanelSplitNode,
} from "~/rightPanelSplitLayout";

export interface RightPanelPanePlacement {
  readonly touchesTopEdge: boolean;
  readonly touchesLeftEdge: boolean;
  readonly isTopRightCorner: boolean;
}

interface RightPanelSplitViewProps {
  readonly node: RightPanelLayoutNode;
  readonly placement: RightPanelPanePlacement;
  readonly onResizeSplit: (splitId: string, sizes: readonly number[]) => void;
  readonly renderPane: (pane: RightPanelPaneNode, placement: RightPanelPanePlacement) => ReactNode;
}

function clampDividerPair(input: {
  readonly firstStartPx: number;
  readonly pairPx: number;
  readonly minFirstPx: number;
  readonly minSecondPx: number;
  readonly rawFirstPx: number;
}): number {
  const { pairPx, minFirstPx, minSecondPx, rawFirstPx } = input;
  const maxFirstPx = Math.max(minFirstPx, pairPx - minSecondPx);
  if (minFirstPx + minSecondPx >= pairPx) {
    // Container is tighter than the sum of subtree minimums: split proportionally to minimums.
    return (pairPx * minFirstPx) / Math.max(1, minFirstPx + minSecondPx);
  }
  return Math.max(minFirstPx, Math.min(maxFirstPx, rawFirstPx));
}

function SplitDivider(props: {
  readonly direction: RightPanelSplitDirection;
  readonly splitNode: RightPanelSplitNode;
  readonly index: number;
  readonly containerRef: React.RefObject<HTMLDivElement | null>;
  readonly sizesRef: React.RefObject<readonly number[]>;
  readonly onPreviewSizes: (sizes: number[] | null) => void;
  readonly onCommitSizes: (sizes: number[]) => void;
}) {
  const gt = useGT();
  const { direction, splitNode, index, containerRef, sizesRef, onPreviewSizes, onCommitSizes } =
    props;
  const isVertical = direction === "vertical";
  const latestSizesRef = useRef<number[] | null>(null);

  const drag = useResizeDrag<HTMLDivElement>(() => {
    const container = containerRef.current;
    if (!container) return null;
    const rect = container.getBoundingClientRect();
    const totalDividersPx =
      Math.max(0, splitNode.children.length - 1) * RIGHT_PANEL_SPLIT_DIVIDER_PX;
    const availablePx = (isVertical ? rect.height : rect.width) - totalDividersPx;
    if (availablePx <= 0) return null;

    const currentSizes = [...sizesRef.current];
    const firstSize = currentSizes[index] ?? 50;
    const secondSize = currentSizes[index + 1] ?? 50;
    const pairPercent = firstSize + secondSize;
    const pairPx = (pairPercent / 100) * availablePx;
    const firstStartPx = (firstSize / 100) * availablePx;
    const minFirstPx = computeSubtreeMinSizePx(
      splitNode.children[index]!,
      direction,
      RIGHT_PANEL_MIN_PANE_PX,
      RIGHT_PANEL_SPLIT_DIVIDER_PX,
    );
    const minSecondPx = computeSubtreeMinSizePx(
      splitNode.children[index + 1]!,
      direction,
      RIGHT_PANEL_MIN_PANE_PX,
      RIGHT_PANEL_SPLIT_DIVIDER_PX,
    );
    const releaseShield = acquireBrowserPointerShield();
    latestSizesRef.current = null;

    const applyPx = (clampedFirstPx: number): number => {
      const nextFirstPx = clampDividerPair({
        firstStartPx,
        pairPx,
        minFirstPx,
        minSecondPx,
        rawFirstPx: clampedFirstPx,
      });
      const nextFirstPercent = (nextFirstPx / availablePx) * 100;
      const nextSecondPercent = Math.max(0.5, pairPercent - nextFirstPercent);
      const nextSizes = [...currentSizes];
      nextSizes[index] = nextFirstPercent;
      nextSizes[index + 1] = nextSecondPercent;
      latestSizesRef.current = nextSizes;
      onPreviewSizes(nextSizes);
      return nextFirstPx;
    };

    return {
      width: firstStartPx,
      edge: isVertical ? "bottom" : "right",
      axis: isVertical ? "y" : "x",
      bounds: {
        min: 0,
        max: pairPx,
      },
      resize: (clamped) => applyPx(clamped),
      finish: (_finalPx, moved) => {
        const committed = latestSizesRef.current;
        latestSizesRef.current = null;
        onPreviewSizes(null);
        if (moved && committed) {
          onCommitSizes(committed);
        }
      },
      cleanup: (committed) => {
        releaseShield();
        if (!committed) {
          latestSizesRef.current = null;
          onPreviewSizes(null);
        }
      },
    };
  });

  const resetEqual = () => {
    const equal = 100 / splitNode.children.length;
    onCommitSizes(Array.from({ length: splitNode.children.length }, () => equal));
  };

  return (
    <div
      ref={drag.ref}
      role="separator"
      aria-orientation={isVertical ? "horizontal" : "vertical"}
      aria-label={isVertical ? gt`Resize vertical split` : gt`Resize horizontal split`}
      data-right-panel-split-divider={splitNode.id}
      data-split-direction={direction}
      onPointerDown={drag.onPointerDown}
      onPointerMove={drag.onPointerMove}
      onPointerUp={drag.onPointerUp}
      onPointerCancel={drag.onPointerCancel}
      onLostPointerCapture={drag.onLostPointerCapture}
      onDoubleClick={resetEqual}
      className={cn(
        "relative z-20 shrink-0 bg-border transition-colors select-none hover:bg-primary/60 [-webkit-app-region:no-drag]",
        isVertical
          ? "h-px w-full cursor-row-resize before:absolute before:inset-x-0 before:-inset-y-1 before:content-['']"
          : "h-full w-px cursor-col-resize before:absolute before:inset-y-0 before:-inset-x-1 before:content-['']",
      )}
    />
  );
}

function SplitContainer(props: {
  readonly splitNode: RightPanelSplitNode;
  readonly placement: RightPanelPanePlacement;
  readonly onResizeSplit: (splitId: string, sizes: readonly number[]) => void;
  readonly renderPane: (pane: RightPanelPaneNode, placement: RightPanelPanePlacement) => ReactNode;
}) {
  const { splitNode, placement, onResizeSplit, renderPane } = props;
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [previewSizes, setPreviewSizes] = useState<number[] | null>(null);
  const activeSizes =
    previewSizes && previewSizes.length === splitNode.children.length
      ? previewSizes
      : splitNode.sizes;
  const sizesRef = useRef<readonly number[]>(activeSizes);
  sizesRef.current = activeSizes;
  const isVertical = splitNode.direction === "vertical";

  return (
    <div
      ref={containerRef}
      data-right-panel-split={splitNode.id}
      data-split-direction={splitNode.direction}
      className={cn(
        "flex h-full min-h-0 w-full min-w-0 flex-1 overflow-hidden",
        isVertical ? "flex-col" : "flex-row",
      )}
    >
      {splitNode.children.map((child, index) => {
        const isFirst = index === 0;
        const isLast = index === splitNode.children.length - 1;
        const childPlacement: RightPanelPanePlacement = isVertical
          ? {
              touchesTopEdge: placement.touchesTopEdge && isFirst,
              touchesLeftEdge: placement.touchesLeftEdge,
              isTopRightCorner: placement.isTopRightCorner && isFirst,
            }
          : {
              touchesTopEdge: placement.touchesTopEdge,
              touchesLeftEdge: placement.touchesLeftEdge && isFirst,
              isTopRightCorner: placement.isTopRightCorner && isLast,
            };
        const size = activeSizes[index] ?? 100 / splitNode.children.length;
        return (
          <Fragment key={child.id}>
            {index > 0 ? (
              <SplitDivider
                direction={splitNode.direction}
                splitNode={splitNode}
                index={index - 1}
                containerRef={containerRef}
                sizesRef={sizesRef}
                onPreviewSizes={setPreviewSizes}
                onCommitSizes={(sizes) => onResizeSplit(splitNode.id, sizes)}
              />
            ) : null}
            <div
              className="flex min-h-0 min-w-0 overflow-hidden"
              style={{ flexGrow: size, flexShrink: 1, flexBasis: 0 }}
            >
              <RightPanelSplitView
                node={child}
                placement={childPlacement}
                onResizeSplit={onResizeSplit}
                renderPane={renderPane}
              />
            </div>
          </Fragment>
        );
      })}
    </div>
  );
}

export function RightPanelSplitView({
  node,
  placement,
  onResizeSplit,
  renderPane,
}: RightPanelSplitViewProps) {
  if (node.type === "pane") {
    return renderPane(node, placement);
  }
  return (
    <SplitContainer
      splitNode={node}
      placement={placement}
      onResizeSplit={onResizeSplit}
      renderPane={renderPane}
    />
  );
}
